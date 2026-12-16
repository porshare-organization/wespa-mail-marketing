
const express = require("express");
const jwt = require("jsonwebtoken");
const pool = require("../db");

const {
  createTransport,
  closeTransport
} = require("../mail");

const router = express.Router();

const PUBLIC_URL = (
  process.env.PUBLIC_URL ||
  process.env.RENDER_EXTERNAL_URL ||
  "http://localhost:3000"
).replace(/\/$/, "");

const WORKER_INTERVAL = 5000;

// A stable lock ID shared by all Render instances of this application.
const WORKER_LOCK_ID = 81234567;

let workerRunning = false;
let workerStarted = false;
let workerStopping = false;
let workerTimer = null;
let transporter = null;

function logError(label, error) {
  console.error(label, {
    message: error.message,
    code: error.code || null,
    command: error.command || null
  });
}

function makeUnsubscribeLink(email) {
  if (!process.env.JWT_SECRET) {
    throw new Error("JWT_SECRET is missing.");
  }

  const token = jwt.sign(
    { type: "unsubscribe", email },
    process.env.JWT_SECRET,
    { expiresIn: "365d" }
  );

  return `${PUBLIC_URL}/api/unsubscribe?token=${encodeURIComponent(token)}`;
}

function getTransporter() {
  if (!transporter) {
    transporter = createTransport();
  }

  return transporter;
}

async function safeRollback(client) {
  try {
    await client.query("ROLLBACK");
  } catch (error) {
    logError("Transaction rollback error:", error);
  }
}

function validateId(id) {
  return /^\d+$/.test(id);
}

// LIST CAMPAIGNS

router.get("/", async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        c.*,
        COUNT(r.id)::int AS recipients,
        COUNT(r.id) FILTER (
          WHERE r.status = 'sent'
        )::int AS sent,
        COUNT(r.id) FILTER (
          WHERE r.status = 'failed'
        )::int AS failed,
        COUNT(r.id) FILTER (
          WHERE r.status = 'pending'
        )::int AS pending,
        COUNT(r.id) FILTER (
          WHERE r.status = 'queued'
        )::int AS processing,
        COUNT(r.id) FILTER (
          WHERE r.status = 'unsubscribed'
        )::int AS unsubscribed
      FROM campaigns c
      LEFT JOIN campaign_recipients r
        ON r.campaign_id = c.id
      GROUP BY c.id
      ORDER BY c.created_at DESC
    `);

    res.json({ campaigns: result.rows });
  } catch (error) {
    logError("Campaign listing error:", error);

    res.status(500).json({
      error: "Could not load campaigns."
    });
  }
});

// CREATE CAMPAIGN

router.post("/", async (req, res) => {
  try {
    const {
      name,
      subject,
      html_body,
      text_body
    } = req.body;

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
      message: "Campaign created successfully.",
      campaign: result.rows[0]
    });
  } catch (error) {
    logError("Create campaign error:", error);

    res.status(500).json({
      error: "Could not create campaign."
    });
  }
});

// GET CAMPAIGN

router.get("/:id", async (req, res) => {
  if (!validateId(req.params.id)) {
    return res.status(400).json({
      error: "Invalid campaign ID."
    });
  }

  try {
    const result = await pool.query(
      "SELECT * FROM campaigns WHERE id = $1",
      [req.params.id]
    );

    if (!result.rows.length) {
      return res.status(404).json({
        error: "Campaign not found."
      });
    }

    res.json({ campaign: result.rows[0] });
  } catch (error) {
    logError("Get campaign error:", error);

    res.status(500).json({
      error: "Could not load campaign."
    });
  }
});

// CAMPAIGN STATISTICS

router.get("/:id/stats", async (req, res) => {
  if (!validateId(req.params.id)) {
    return res.status(400).json({
      error: "Invalid campaign ID."
    });
  }

  try {
    const result = await pool.query(
      `SELECT status, COUNT(*)::int AS total
       FROM campaign_recipients
       WHERE campaign_id = $1
       GROUP BY status
       ORDER BY status`,
      [req.params.id]
    );

    res.json({ statistics: result.rows });
  } catch (error) {
    logError("Campaign statistics error:", error);

    res.status(500).json({
      error: "Could not load campaign statistics."
    });
  }
});

// START / SEND CAMPAIGN

router.post("/:id/send", async (req, res) => {
  const id = req.params.id;

  if (!validateId(id)) {
    return res.status(400).json({
      error: "Invalid campaign ID."
    });
  }

  let client;
  let transactionStarted = false;

  try {
    // Do not verify SMTP here.
    // Queueing must not depend on SMTP availability.

    client = await pool.connect();

    await client.query("BEGIN");
    transactionStarted = true;

    const campaignResult = await client.query(
      `SELECT *
       FROM campaigns
       WHERE id = $1
       FOR UPDATE`,
      [id]
    );

    const campaign = campaignResult.rows[0];

    if (!campaign) {
      await client.query("ROLLBACK");
      transactionStarted = false;

      return res.status(404).json({
        error: "Campaign not found."
      });
    }

    if (
      ["queued", "sending", "sent"].includes(campaign.status)
    ) {
      await client.query("ROLLBACK");
      transactionStarted = false;

      return res.status(409).json({
        error: "Campaign is already queued, sending or sent."
      });
    }

    if (campaign.status === "paused") {
      await client.query("ROLLBACK");
      transactionStarted = false;

      return res.status(409).json({
        error: "Campaign is paused."
      });
    }

    // Recipient selection:
    // - If req.body.emails is omitted, use all eligible subscribed contacts.
    // - If provided, only the listed existing contacts are considered.
    // Every selected address must have documented consent and not be suppressed.
    const hasCustomRecipients = Object.prototype.hasOwnProperty.call(
      req.body || {},
      "emails"
    );

    let selectedEmails = null;

    if (hasCustomRecipients) {
      if (!Array.isArray(req.body.emails) || req.body.emails.length === 0) {
        await client.query("ROLLBACK");
        transactionStarted = false;
        return res.status(400).json({
          error: "Enter at least one recipient email address."
        });
      }

      if (req.body.emails.length > 1000) {
        await client.query("ROLLBACK");
        transactionStarted = false;
        return res.status(400).json({
          error: "You can select a maximum of 1,000 recipient addresses per campaign."
        });
      }

      const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      selectedEmails = [...new Set(req.body.emails.map(value =>
        typeof value === "string" ? value.trim().toLowerCase() : ""
      ))];

      if (selectedEmails.some(value => !emailPattern.test(value))) {
        await client.query("ROLLBACK");
        transactionStarted = false;
        return res.status(400).json({
          error: "One or more email addresses are invalid."
        });
      }

      const eligibleResult = await client.query(
        `SELECT LOWER(c.email) AS email
         FROM contacts c
         WHERE LOWER(c.email) = ANY($1::text[])
           AND c.consent_status = 'subscribed'
           AND c.consent_source IS NOT NULL
           AND c.consented_at IS NOT NULL
           AND NOT EXISTS (
             SELECT 1
             FROM suppressions s
             WHERE LOWER(s.email) = LOWER(c.email)
           )`,
        [selectedEmails]
      );

      const eligibleEmails = new Set(eligibleResult.rows.map(row => row.email));
      const rejectedEmails = selectedEmails.filter(value => !eligibleEmails.has(value));

      if (rejectedEmails.length) {
        await client.query("ROLLBACK");
        transactionStarted = false;
        return res.status(400).json({
          error: "These addresses are not eligible subscribed contacts (missing documented consent or suppressed): " + rejectedEmails.join(", ")
        });
      }

      await client.query(
        `INSERT INTO campaign_recipients (campaign_id, contact_id)
         SELECT $1, c.id
         FROM contacts c
         WHERE LOWER(c.email) = ANY($2::text[])
           AND c.consent_status = 'subscribed'
           AND c.consent_source IS NOT NULL
           AND c.consented_at IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM suppressions s
             WHERE LOWER(s.email) = LOWER(c.email)
           )
         ON CONFLICT (campaign_id, contact_id) DO NOTHING`,
        [id, selectedEmails]
      );

      // Retry failed recipients only from the addresses selected this time.
      await client.query(
        `UPDATE campaign_recipients r
         SET status = 'pending'
         FROM contacts c
         WHERE r.campaign_id = $1
           AND r.contact_id = c.id
           AND r.status = 'failed'
           AND LOWER(c.email) = ANY($2::text[])
           AND c.consent_status = 'subscribed'
           AND c.consent_source IS NOT NULL
           AND c.consented_at IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM suppressions s
             WHERE LOWER(s.email) = LOWER(c.email)
           )`,
        [id, selectedEmails]
      );
    } else {
      // Default behavior remains: send to all eligible subscribed contacts.
      await client.query(
        `INSERT INTO campaign_recipients
         (campaign_id, contact_id)
         SELECT $1, c.id
         FROM contacts c
         WHERE c.consent_status = 'subscribed'
           AND c.consent_source IS NOT NULL
           AND c.consented_at IS NOT NULL
           AND NOT EXISTS (
             SELECT 1
             FROM suppressions s
             WHERE LOWER(s.email) = LOWER(c.email)
           )
         ON CONFLICT (campaign_id, contact_id)
         DO NOTHING`,
        [id]
      );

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
             SELECT 1
             FROM suppressions s
             WHERE LOWER(s.email) = LOWER(c.email)
           )`,
        [id]
      );
    }

    const count = await client.query(
      `SELECT COUNT(*)::int AS total
       FROM campaign_recipients
       WHERE campaign_id = $1
         AND status = 'pending'`,
      [id]
    );

    const total = count.rows[0].total;

    if (!total) {
      await client.query("ROLLBACK");
      transactionStarted = false;

      return res.status(400).json({
        error: "No eligible subscribed contacts were found."
      });
    }

    await client.query(
      `UPDATE campaigns
       SET status = 'queued',
           updated_at = NOW()
       WHERE id = $1`,
      [id]
    );

    await client.query("COMMIT");
    transactionStarted = false;

    res.status(202).json({
      message: "Campaign queued successfully.",
      campaign_id: id,
      recipients: total,
      status: "queued"
    });

    // Start processing without blocking the HTTP response.
    processCampaigns().catch(error => {
      logError("Immediate campaign worker error:", error);
    });

  } catch (error) {
    if (transactionStarted && client) {
      await safeRollback(client);
    }

    logError("Campaign queue error:", error);

    if (!res.headersSent) {
      res.status(500).json({
        error: "Could not start campaign."
      });
    }
  } finally {
    if (client) {
      client.release();
    }
  }
});

// UPDATE RECIPIENT STATUS

async function updateRecipientStatus(
  recipientId,
  status,
  messageId = null
) {
  await pool.query(
    `UPDATE campaign_recipients
     SET status = $1,
         message_id = COALESCE($2, message_id),
         sent_at = CASE
           WHEN $1 = 'sent' THEN NOW()
           ELSE sent_at
         END
     WHERE id = $3`,
    [status, messageId, recipientId]
  );
}

// LOG EMAIL EVENT

async function logEmailEvent(
  recipientId,
  eventType,
  details
) {
  try {
    await pool.query(
      `INSERT INTO email_events
       (campaign_recipient_id, event_type, details)
       VALUES ($1, $2, $3)`,
      [
        recipientId,
        eventType,
        JSON.stringify(details)
      ]
    );
  } catch (error) {
    logError("Email event logging error:", error);
  }
}

// COMPLETE CAMPAIGNS

async function completeCampaigns() {
  await pool.query(
    `UPDATE campaigns cp
     SET status = CASE
       WHEN EXISTS (
         SELECT 1
         FROM campaign_recipients r
         WHERE r.campaign_id = cp.id
           AND r.status = 'failed'
       )
       THEN 'failed'
       ELSE 'sent'
     END,
     updated_at = NOW()
     WHERE cp.status IN ('queued', 'sending')
       AND EXISTS (
         SELECT 1
         FROM campaign_recipients r
         WHERE r.campaign_id = cp.id
       )
       AND NOT EXISTS (
         SELECT 1
         FROM campaign_recipients r
         WHERE r.campaign_id = cp.id
           AND r.status IN ('pending', 'queued')
       )`
  );
}

// PROCESS CAMPAIGNS

async function processCampaigns() {
  if (workerRunning || workerStopping) {
    return;
  }

  workerRunning = true;

  let lockClient = null;
  let lockAcquired = false;

  try {
    // Obtain a session-level PostgreSQL advisory lock.
    // This prevents two Render instances from processing together.
    lockClient = await pool.connect();

    const lockResult = await lockClient.query(
      "SELECT pg_try_advisory_lock($1) AS locked",
      [WORKER_LOCK_ID]
    );

    lockAcquired = lockResult.rows[0].locked;

    if (!lockAcquired) {
      return;
    }

    // Only the lock owner can recover interrupted queued recipients.
    // This is safe across instances because the advisory lock is held.
    await pool.query(
      `UPDATE campaign_recipients
       SET status = 'pending'
       WHERE status = 'queued'`
    );

    const mailer = getTransporter();

    while (!workerStopping) {
      let client;
      let recipient;

      try {
        client = await pool.connect();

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
           JOIN contacts c
             ON c.id = r.contact_id
           JOIN campaigns cp
             ON cp.id = r.campaign_id
           WHERE r.status = 'pending'
             AND cp.status IN ('queued', 'sending')
           ORDER BY r.id
           LIMIT 1
           FOR UPDATE OF r SKIP LOCKED`
        );

        recipient = result.rows[0];

        if (recipient) {
          await client.query(
            `UPDATE campaign_recipients
             SET status = 'queued'
             WHERE id = $1`,
            [recipient.recipient_id]
          );

          await client.query(
            `UPDATE campaigns
             SET status = 'sending',
                 updated_at = NOW()
             WHERE id = $1`,
            [recipient.campaign_id]
          );
        }

        await client.query("COMMIT");

      } catch (error) {
        if (client) {
          await safeRollback(client);
        }

        throw error;
      } finally {
        if (client) {
          client.release();
        }
      }

      if (!recipient) {
        break;
      }

      // Recheck consent immediately before delivery.
      const eligible = await pool.query(
        `SELECT 1
         FROM contacts c
         JOIN campaign_recipients r
           ON r.contact_id = c.id
         WHERE r.id = $1
           AND LOWER(c.email) = LOWER($2)
           AND c.consent_status = 'subscribed'
           AND c.consent_source IS NOT NULL
           AND c.consented_at IS NOT NULL
           AND NOT EXISTS (
             SELECT 1
             FROM suppressions s
             WHERE LOWER(s.email) = LOWER(c.email)
           )`,
        [
          recipient.recipient_id,
          recipient.email
        ]
      );

      if (!eligible.rowCount) {
        await updateRecipientStatus(
          recipient.recipient_id,
          "unsubscribed"
        );

        continue;
      }

      try {
        const unsubscribe = makeUnsubscribeLink(
          recipient.email
        );

        const info = await mailer.sendMail({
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

        await updateRecipientStatus(
          recipient.recipient_id,
          "sent",
          info.messageId || null
        );

        await logEmailEvent(
          recipient.recipient_id,
          "sent",
          {
            messageId: info.messageId || null
          }
        );

        console.log(
          "Campaign email sent:",
          recipient.email
        );

      } catch (error) {
        logError("SMTP sending error:", error);

        await updateRecipientStatus(
          recipient.recipient_id,
          "failed"
        );

        await logEmailEvent(
          recipient.recipient_id,
          "failed",
          {
            error: error.message
          }
        );
      }
    }

    await completeCampaigns();

  } catch (error) {
    logError("Campaign worker error:", error);

  } finally {
    if (lockClient) {
      if (lockAcquired) {
        try {
          await lockClient.query(
            "SELECT pg_advisory_unlock($1)",
            [WORKER_LOCK_ID]
          );
        } catch (error) {
          logError("Worker lock release error:", error);
        }
      }

      lockClient.release();
    }

    workerRunning = false;
  }
}

// START WORKER

function startWorker() {
  if (workerStarted) {
    return;
  }

  workerStarted = true;
  workerStopping = false;

  console.log("Wespa campaign worker started.");

  processCampaigns().catch(error => {
    logError("Initial worker error:", error);
  });

  workerTimer = setInterval(() => {
    processCampaigns().catch(error => {
      logError("Scheduled worker error:", error);
    });
  }, WORKER_INTERVAL);

  if (workerTimer.unref) {
    workerTimer.unref();
  }
}

// STOP WORKER

async function stopWorker() {
  if (!workerStarted) {
    return;
  }

  console.log("Stopping Wespa campaign worker.");

  workerStopping = true;

  if (workerTimer) {
    clearInterval(workerTimer);
    workerTimer = null;
  }

  while (workerRunning) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }

  closeTransport();
  transporter = null;

  workerStarted = false;

  console.log("Wespa campaign worker stopped.");
}

// EXPORTS

module.exports = router;
module.exports.startWorker = startWorker;
module.exports.stopWorker = stopWorker;
module.exports.processCampaigns = processCampaigns;
