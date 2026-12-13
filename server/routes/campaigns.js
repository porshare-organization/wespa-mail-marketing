
const express = require("express");
const jwt = require("jsonwebtoken");
const pool = require("../db");
const { createTransport } = require("../mail");

const router = express.Router();

const PUBLIC_URL = (
  process.env.PUBLIC_URL ||
  process.env.RENDER_EXTERNAL_URL ||
  "http://localhost:3000"
).replace(/\/$/, "");

function makeUnsubscribeLink(email) {
  const token = jwt.sign(
    { type: "unsubscribe", email },
    process.env.JWT_SECRET,
    { expiresIn: "365d" }
  );

  return `${PUBLIC_URL}/api/unsubscribe?token=${encodeURIComponent(token)}`;
}

// LIST CAMPAIGNS
router.get("/", async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT c.*,
        COUNT(r.id)::int AS recipients,
        COUNT(r.id) FILTER (WHERE r.status = 'sent')::int AS sent,
        COUNT(r.id) FILTER (WHERE r.status = 'failed')::int AS failed,
        COUNT(r.id) FILTER (WHERE r.status = 'pending')::int AS pending
      FROM campaigns c
      LEFT JOIN campaign_recipients r ON r.campaign_id = c.id
      GROUP BY c.id
      ORDER BY c.created_at DESC
    `);

    res.json({ campaigns: result.rows });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});

    console.error("CAMPAIGN QUEUE FAILURE:", {
      message: error.message,
      code: error.code,
      detail: error.detail,
      constraint: error.constraint
    });

    res.status(500).json({
      error: "Campaign queue failed.",
      diagnostic: error.message
    });
  } finally {
    client.release();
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
        error: "Campaign name, subject and email content are required."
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
      message: "Campaign created.",
      campaign: result.rows[0]
    });
  } catch (error) {
    console.error("Create campaign:", error.message);
    res.status(500).json({ error: "Could not create campaign." });
  }
});

// GET CAMPAIGN
router.get("/:id", async (req, res) => {
  try {
    const result = await pool.query(
      "SELECT * FROM campaigns WHERE id = $1",
      [req.params.id]
    );

    if (!result.rows.length) {
      return res.status(404).json({ error: "Campaign not found." });
    }

    res.json({ campaign: result.rows[0] });
  } catch (error) {
    res.status(500).json({ error: "Could not load campaign." });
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
    res.status(500).json({ error: "Could not load statistics." });
  }
});

// START CAMPAIGN
router.post("/:id/send", async (req, res) => {
  const client = await pool.connect();

  try {
    const id = req.params.id;

    if (!/^\d+$/.test(id)) {
      return res.status(400).json({ error: "Invalid campaign ID." });
    }

    const campaignResult = await client.query(
      "SELECT * FROM campaigns WHERE id = $1 FOR UPDATE",
      [id]
    );

    const campaign = campaignResult.rows[0];

    if (!campaign) {
      return res.status(404).json({ error: "Campaign not found." });
    }

    if (["queued", "sending", "sent"].includes(campaign.status)) {
      return res.status(409).json({
        error: "This campaign is already queued, sending or sent."
      });
    }

    if (campaign.status === "paused") {
      return res.status(409).json({
        error: "Resume functionality is not enabled yet."
      });
    }

    // Verify Mailcow SMTP before queueing.
    const transporter = createTransport();
    await transporter.verify();

    await client.query("BEGIN");

    // Only contacts with documented subscription consent.
    await client.query(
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
       ON CONFLICT (campaign_id, contact_id) DO NOTHING`,
      [id]
    );

    // Retry failed recipients only after another eligibility check.
    await client.query(
      `UPDATE campaign_recipients r
       SET status = 'pending'
       FROM contacts c
       WHERE r.campaign_id = $1
         AND r.contact_id = c.id
         AND r.status = 'failed'
         AND c.consent_status = 'subscribed'
         AND c.consent_source IS NOT NULL
         AND c.consented_at IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM suppressions s
           WHERE LOWER(s.email) = LOWER(c.email)
         )`,
      [id]
    );

    const count = await client.query(
      `SELECT COUNT(*)::int AS total
       FROM campaign_recipients
       WHERE campaign_id = $1 AND status = 'pending'`,
      [id]
    );

    if (!count.rows[0].total) {
      await client.query("ROLLBACK");

      return res.status(400).json({
        error: "No eligible subscribed contacts were found."
      });
    }

    await client.query(
      `UPDATE campaigns
       SET status = 'queued', updated_at = NOW()
       WHERE id = $1`,
      [id]
    );

    await client.query("COMMIT");

    res.status(202).json({
      message: "Campaign queued successfully.",
      campaign_id: id,
      recipients: count.rows[0].total
    });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Campaign queue error:", error.message);

    res.status(500).json({
      error: "Could not queue campaign. Check SMTP and database settings."
    });
  } finally {
    client.release();
  }
});

// DATABASE-BACKED SENDING WORKER
let workerRunning = false;

async function processCampaigns() {
  if (workerRunning) return;

  workerRunning = true;

  try {
    const transporter = createTransport();

    while (true) {
      const client = await pool.connect();
      let recipient;

      try {
        await client.query("BEGIN");

        const result = await client.query(
          `SELECT
             r.id AS recipient_id,
             r.campaign_id,
             c.email,
             cp.subject,
             cp.html_body,
             cp.text_body
           FROM campaign_recipients r
           JOIN contacts c ON c.id = r.contact_id
           JOIN campaigns cp ON cp.id = r.campaign_id
           WHERE r.status = 'pending'
             AND cp.status IN ('queued', 'sending')
           ORDER BY r.id
           LIMIT 1
           FOR UPDATE OF r SKIP LOCKED`
        );

        recipient = result.rows[0];

        if (!recipient) {
          await client.query(
            `UPDATE campaigns cp
             SET status = CASE
               WHEN EXISTS (
                 SELECT 1 FROM campaign_recipients r
                 WHERE r.campaign_id = cp.id
                   AND r.status = 'failed'
               ) THEN 'failed'
               ELSE 'sent'
             END,
             updated_at = NOW()
             WHERE cp.status IN ('queued', 'sending')
               AND NOT EXISTS (
                 SELECT 1 FROM campaign_recipients r
                 WHERE r.campaign_id = cp.id
                   AND r.status IN ('pending', 'queued')
               )`
          );

          await client.query("COMMIT");
          break;
        }

        await client.query(
          `UPDATE campaigns
           SET status = 'sending', updated_at = NOW()
           WHERE id = $1`,
          [recipient.campaign_id]
        );

        await client.query(
          `UPDATE campaign_recipients
           SET status = 'queued'
           WHERE id = $1`,
          [recipient.recipient_id]
        );

        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }

      // Check current consent and suppression immediately before sending.
      const eligible = await pool.query(
        `SELECT 1 FROM contacts c
         WHERE LOWER(c.email) = LOWER($1)
           AND c.consent_status = 'subscribed'
           AND c.consent_source IS NOT NULL
           AND c.consented_at IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM suppressions s
             WHERE LOWER(s.email) = LOWER(c.email)
           )`,
        [recipient.email]
      );

      if (!eligible.rowCount) {
        await pool.query(
          `UPDATE campaign_recipients
           SET status = 'unsubscribed'
           WHERE id = $1`,
          [recipient.recipient_id]
        );

        continue;
      }

      try {
        const unsubscribe = makeUnsubscribeLink(recipient.email);

        const info = await transporter.sendMail({
          from: process.env.SMTP_FROM || process.env.SMTP_USER,
          to: recipient.email,
          subject: recipient.subject,
          html: `${recipient.html_body}
            <hr>
            <p>
              <a href="${unsubscribe}">Unsubscribe</a>
            </p>`,
          text: `${recipient.text_body || ""}
          
Unsubscribe: ${unsubscribe}`,
          headers: {
            "List-Unsubscribe": `<${unsubscribe}>`,
            "List-Unsubscribe-Post": "List-Unsubscribe=One-Click"
          }
        });

        await pool.query(
          `UPDATE campaign_recipients
           SET status = 'sent',
               message_id = $1,
               sent_at = NOW()
           WHERE id = $2`,
          [info.messageId || null, recipient.recipient_id]
        );

        await pool.query(
          `INSERT INTO email_events
           (campaign_recipient_id, event_type, details)
           VALUES ($1, 'sent', $2)`,
          [
            recipient.recipient_id,
            JSON.stringify({
              messageId: info.messageId || null
            })
          ]
        );
      } catch (error) {
        console.error(
          "SMTP sending failed:",
          recipient.email,
          error.message
        );

        await pool.query(
          `UPDATE campaign_recipients
           SET status = 'failed'
           WHERE id = $1`,
          [recipient.recipient_id]
        );

        await pool.query(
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
  } catch (error) {
    console.error("Campaign worker error:", error.message);
  } finally {
    workerRunning = false;
  }
}

function startWorker() {
  console.log("Wespa campaign worker started.");

  // Recover abandoned queued recipients after a process restart.
  // This can cause duplicate delivery if a process crashed after SMTP
  // accepted a message but before its database update completed.
  pool.query(
    `UPDATE campaign_recipients
     SET status = 'pending'
     WHERE status = 'queued'
       AND campaign_id IN (
         SELECT id FROM campaigns
         WHERE status IN ('queued', 'sending')
       )`
  ).then(() => processCampaigns())
    .catch(error => console.error("Worker recovery:", error.message));

  setInterval(processCampaigns, 5000);
}

module.exports = router;
module.exports.startWorker = startWorker;
