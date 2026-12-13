
const express = require("express");
const jwt = require("jsonwebtoken");
const pool = require("../db");

const router = express.Router();

async function unsubscribe(req, res) {
  const token = req.query.token || req.body?.token;

  try {
    if (!token) {
      return res.status(400).send("Missing unsubscribe token.");
    }

    const payload = jwt.verify(
      token,
      process.env.JWT_SECRET
    );

    if (
      payload.type !== "unsubscribe" ||
      typeof payload.email !== "string"
    ) {
      return res.status(400).send("Invalid unsubscribe token.");
    }

    const email = payload.email.toLowerCase();
    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      await client.query(
        `UPDATE contacts
         SET consent_status = 'unsubscribed',
             updated_at = NOW()
         WHERE LOWER(email) = $1`,
        [email]
      );

      await client.query(
        `INSERT INTO suppressions (email, reason)
         VALUES ($1, 'unsubscribe')
         ON CONFLICT (LOWER(email))
         DO UPDATE SET reason = 'unsubscribe'`,
        [email]
      );

      await client.query(
        `UPDATE campaign_recipients
         SET status = 'unsubscribed'
         WHERE contact_id IN (
           SELECT id FROM contacts WHERE LOWER(email) = $1
         )
         AND status IN ('pending', 'queued')`,
        [email]
      );

      await client.query("COMMIT");

      return res.send(
        "You have successfully unsubscribed."
      );
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    return res.status(400).send(
      "Unable to process unsubscribe request."
    );
  }
}

router.get("/", unsubscribe);
router.post("/", express.urlencoded({ extended: false }), unsubscribe);

module.exports = router;
