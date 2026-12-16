const express = require("express");
const router = express.Router();
const pool = require("./db");

const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function validEmail(value) {
  return typeof value === "string" &&
    value.length <= 255 &&
    emailRegex.test(value.trim());
}

// Add one contact using email only. A new contact is NEVER auto-subscribed.
router.post("/", async (req, res) => {
  try {
    const email = typeof req.body.email === "string"
      ? req.body.email.trim().toLowerCase()
      : "";

    if (!validEmail(email)) {
      return res.status(400).json({ error: "Enter a valid email address." });
    }

    const result = await pool.query(
      `INSERT INTO contacts (email)
       VALUES ($1)
       ON CONFLICT (LOWER(email)) DO NOTHING
       RETURNING id, email, first_name, last_name, consent_status, consent_source, consented_at, created_at`,
      [email]
    );

    if (!result.rows.length) {
      return res.status(409).json({ error: "This email address already exists in Contacts." });
    }

    return res.status(201).json({
      message: "Contact added. Consent remains unknown until genuine permission is documented.",
      contact: result.rows[0]
    });
  } catch (error) {
    console.error("Add contact error:", { message: error.message, code: error.code });
    return res.status(500).json({ error: "Could not add contact." });
  }
});

// Paginated contact list, with total count for the UI.
router.get("/", async (req, res) => {
  try {
    const parsedPage = Number.parseInt(req.query.page, 10);
    const parsedLimit = Number.parseInt(req.query.limit, 10);
    const page = Number.isFinite(parsedPage) ? Math.max(1, parsedPage) : 1;
    const limit = Number.isFinite(parsedLimit) ? Math.min(100, Math.max(1, parsedLimit)) : 25;
    const offset = (page - 1) * limit;

    const [rows, count] = await Promise.all([
      pool.query(
        `SELECT id, email, first_name, last_name, company,
                consent_status, consent_source, consented_at, created_at
         FROM contacts
         ORDER BY created_at DESC, id DESC
         LIMIT $1 OFFSET $2`,
        [limit, offset]
      ),
      pool.query("SELECT COUNT(*)::int AS total FROM contacts")
    ]);

    return res.json({
      contacts: rows.rows,
      page,
      limit,
      total: count.rows[0].total
    });
  } catch (error) {
    console.error("Contact listing error:", { message: error.message, code: error.code });
    return res.status(500).json({ error: "Could not retrieve contacts." });
  }
});

module.exports = router;
