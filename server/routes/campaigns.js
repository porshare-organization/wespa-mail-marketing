
const express = require("express");
const jwt = require("jsonwebtoken");
const pool = require("../db");
const { createTransport, getPublicUrl } = require("../mail");

const router = express.Router();
const activeCampaigns = new Set();

function unsubscribeToken(email) {
  if (!process.env.JWT_SECRET) {
    throw new Error("JWT_SECRET is not configured");
  }

  return jwt.sign(
    { type: "unsubscribe", email },
    process.env.JWT_SECRET,
    { expiresIn: "365d" }
  );
}

function unsubscribeLink(email) {
  const token = unsubscribeToken(email);

  return `${getPublicUrl()}/api/unsubscribe?token=${encodeURIComponent(token)}`;
}

// LIST CAMPAIGNS
router.get("/", async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        c.*,
        COUNT(r.id)::int AS recipient_count,
        COUNT(r.id) FILTER (WHERE r.status = 'sent')::int AS sent_count,
        COUNT(r.id) FILTER (WHERE r.status = 'failed')::int AS failed_count
      FROM campaigns c
      LEFT JOIN campaign_recipients r ON r.campaign_id = c.id
      GROUP BY c.id
      ORDER BY c.created_at DESC
      LIMIT 100
    `);

    res.json({ campaigns: result.rows });
  } catch (error) {
    console.error("Campaign listing:", error.message);
    res.status(500).json({ error: "Could not retrieve campaigns" });
  }
});

// CREATE CAMPAIGN
router.post("/", async (req, res) => {
  try {
    const { name, subject, html_body, text_body } = req.body;

    if (
      typeof name !== "string" ||
      typeof subject !== "string" ||
      typeof html_body !== "string" ||
      !name.trim() ||
      !subject.trim() ||
      !html_body.trim() ||
      name.length > 255 ||
      subject.length > 255
    ) {
      return res.status(400).json({
        error: "Campaign name, subject and HTML content are required."
      });
    }

    const result = await pool.query(
      `INSERT INTO campaigns
       (created_by, name, subject, html_body, text_body)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [
        req.user.id,
        name.trim(),
        subject.trim(),
        html_body,
        typeof text_body === "string" ? text_body : null
      ]
    );

    res.status(201).json({
      message: "Campaign created successfully",
      campaign: result.rows[0]
    });
  } catch (error) {
    console.error("Campaign creation:", error.message);
    res.status(500).json({ error: "Could not create campaign" });
  }
});

// CAMPAIGN DETAILS
router.get("/:id", async (req, res) => {
  try {
    const result = await pool.query(
      "SELECT * FROM campaigns WHERE id = $1",
      [req.params.id]
    );

    if (!result.rows.length) {
      return res.status(404).json({ error: "Campaign not found" });
    }

    res.json({ campaign: result.rows[0] });
  } catch (error) {
    res.status(500).json({ error: "Could not retrieve campaign" });
  }
});

// CAMPAIGN STATISTICS
router.get("/:id/stats", async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT status, COUNT(*)::int AS total
       FROM campaign_recipients
       WHERE campaign_id = $1
       GROUP BY status`,
      [req.params.id]
    );

    res.json({ statistics: result.rows });
  } catch (error) {
    res.status(500).json({ error: "Could not retrieve statistics" });
  }
});

// PROCESS CAMPAIGN IN THE BACKGROUND
async function processCampaign(campaignId) {
  if (activeCampaigns.has(String(campaignId))) return;

  activeCampaigns.add(String(campaignId));

  let client;

  try {
    const transporter = createTransport();

    const campaignResult = await pool.query(
      `SELECT * FROM campaigns WHERE id = $1`,
      [campaignId]
    );

    const campaign = campaignResult.rows[0];

    if (!campaign) throw new Error("Campaign not found");

    await pool.query(
      `UPDATE campaigns SET status = 'sending',
       updated_at = NOW() WHERE id = $1`,
      [campaignId]
    );

    // Process in batches of 10.
    while (true) {
      client = await pool.connect();

      let recipients;

      try {
        await client.query("BEGIN");

        recipients = await client.query(
          `SELECT
             r.id AS recipient_id,
             c.id AS contact_id,
             c.email
           FROM campaign_recipients r
           JOIN contacts c ON c.id = r.contact_id
           WHERE r.campaign_id = $1
             AND r.status = 'pending'
           ORDER BY r.id
           LIMIT 10
           FOR UPDATE OF r SKIP LOCKED`,
          [campaignId]
        );

        if (!recipients.rows.length) {
          await client.query("COMMIT");
          break;
        }

        // Recheck consent and suppression immediately before sending.
        for (const recipient of recipients.rows) {
          const eligible = await client.query(
            `SELECT 1
             FROM contacts c
             WHERE c.id = $1
               AND c.consent_status = 'subscribed'
               AND c.consent_source IS NOT NULL
               AND c.consented_at IS NOT NULL
               AND NOT EXISTS (
                 SELECT 1 FROM suppressions s
                 WHERE LOWER(s.email) = LOWER(c.email)
               )`,
            [recipient.contact_id]
          );

          if (!eligible.rowCount) {
            await client.query(
              `UPDATE campaign_recipients
               SET status = 'unsubscribed'
               WHERE id = $1`,
              [recipient.recipient_id]
            );

            continue;
          }

          const link = unsubscribeLink(recipient.email);

          try {
            const html = `${campaign.html_body}
              <hr>
              <p style="font-size:12px;color:#777">
                To stop receiving these emails,
                <a href="${link}">unsubscribe here</a>.
              </p>`;

            const text = `${campaign.text_body || ""}
              
Unsubscribe: ${link}`;

            const info = await transporter.sendMail({
              from: process.env.SMTP_FROM || process.env.SMTP_USER,
              to: recipient.email,
              subject: campaign.subject,
              html,
              text,
              headers: {
                "List-Unsubscribe": `<${link}>`,
                "List-Unsubscribe-Post": "List-Unsubscribe=One-Click"
              }
            });

            await client.query(
              `UPDATE campaign_recipients
               SET status = 'sent',
                   message_id = $1,
                   sent_at = NOW()
               WHERE id = $2`,
              [info.messageId || null, recipient.recipient_id]
            );

            await client.query(
              `INSERT INTO email_events
               (campaign_recipient_id, event_type, details)
               VALUES ($1, 'sent', $2)`,
              [
                recipient.recipient_id,
                JSON.stringify({ messageId: info.messageId || null })
              ]
            );
          } catch (error) {
            console.error(
              "Email sending failed:",
              recipient.email,
              error.message
            );

            await client.query(
              `UPDATE campaign_recipients
               SET status = 'failed'
               WHERE id = $1`,
              [recipient.recipient_id]
            );

            await client.query(
              `INSERT INTO email_events
               (campaign_recipient_id, event_type, details)
               VALUES ($1, 'failed', $2)`,
              [
                recipient.recipient_id,
                JSON.stringify({ error: error.message })
              ]
            );
          }
        }

        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
        client = null;
      }
    }

    const remaining = await pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
         COUNT(*) FILTER (WHERE status = 'failed')::int AS failed
       FROM campaign_recipients
       WHERE campaign_id = $1`,
      [campaignId]
    );

    const stats = remaining.rows[0];

    await pool.query(
      `UPDATE campaigns
       SET status = $2, updated_at = NOW()
       WHERE id = $1`,
      [campaignId, stats.pending > 0 ? "failed" :
        stats.failed > 0 ? "failed" : "sent"]
    );

  } catch (error) {
    console.error("Campaign processing error:", error.message);

    await pool.query(
      `UPDATE campaigns SET status = 'failed',
       updated_at = NOW() WHERE id = $1`,
      [campaignId]
    ).catch(() => {});
  } finally {
    if (client) client.release();
    activeCampaigns.delete(String(campaignId));
  }
}

// START SENDING
router.post("/:id/send", async (req, res) => {
  try {
    const campaignId = req.params.id;

    if (!/^\d+$/.test(campaignId)) {
      return res.status(400).json({ error: "Invalid campaign ID" });
    }

    const campaignResult = await pool.query(
      "SELECT * FROM campaigns WHERE id = $1",
      [campaignId]
    );

    const campaign = campaignResult.rows[0];

    if (!campaign) {
      return res.status(404).json({ error: "Campaign not found" });
    }

    if (campaign.status === "sent" ||
        campaign.status === "sending" ||
        campaign.status === "queued") {
      return res.status(409).json({
        error: "Campaign is already being processed or has been sent."
      });
    }

    // Validate SMTP before accepting the campaign.
    const transporter = createTransport();
    await transporter.verify();

    // Add eligible subscribers only.
    const inserted = await pool.query(
      `INSERT INTO campaign_recipients (campaign_id, contact_id)
       SELECT $1, c.id
       FROM contacts c
       WHERE c.consent_status = 'subscribed'
         AND c.consent_source IS NOT NULL
         AND c.consented_at IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM suppressions s
           WHERE LOWER(s.email) = LOWER(c.email)
         )
       ON CONFLICT (campaign_id, contact_id) DO NOTHING
       RETURNING id`,
      [campaignId]
    );

    // Permit retry of failed recipients after reviewing the failures.
    await pool.query(
      `UPDATE campaign_recipients
       SET status = 'pending'
       WHERE campaign_id = $1 AND status = 'failed'
         AND EXISTS (
           SELECT 1 FROM contacts c
           WHERE c.id = campaign_recipients.contact_id
             AND c.consent_status = 'subscribed'
             AND NOT EXISTS (
               SELECT 1 FROM suppressions s
               WHERE LOWER(s.email) = LOWER(c.email)
             )
         )`,
      [campaignId]
    );

    const count = await pool.query(
      `SELECT COUNT(*)::int AS total
       FROM campaign_recipients
       WHERE campaign_id = $1 AND status = 'pending'`,
      [campaignId]
    );

    if (!count.rows[0].total) {
      return res.status(400).json({
        error: "No eligible subscribed recipients found."
      });
    }

    await pool.query(
      `UPDATE campaigns SET status = 'queued',
       updated_at = NOW() WHERE id = $1`,
      [campaignId]
    );

    setImmediate(() => {
      processCampaign(campaignId);
    });

    res.status(202).json({
      message: "Campaign accepted for sending.",
      campaign_id: campaignId,
      recipients_queued: count.rows[0].total,
      newly_added: inserted.rowCount
    });

  } catch (error) {
    console.error("Campaign send request:", error.message);

    res.status(500).json({
      error: "Could not start campaign sending. Check SMTP configuration."
    });
  }
});

// Resume queued campaigns after a Render restart.
async function resumePendingCampaigns() {
  try {
    const result = await pool.query(
      `SELECT id FROM campaigns
       WHERE status IN ('queued', 'sending')
       ORDER BY created_at`
    );

    for (const campaign of result.rows) {
      setImmediate(() => processCampaign(campaign.id));
    }

    console.log(
      `Resuming ${result.rowCount} pending campaign(s)`
    );
  } catch (error) {
    console.error("Campaign recovery error:", error.message);
  }
}

router.resumePendingCampaigns = resumePendingCampaigns;

module.exports = router;
