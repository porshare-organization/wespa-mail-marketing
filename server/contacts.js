
const express = require("express");
const multer = require("multer");
const { parse } = require("csv-parse/sync");
const router = express.Router();
const pool = require("./db");

const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// =====================================
// CSV UPLOAD CONFIGURATION
// =====================================

const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: 10 * 1024 * 1024,
        files: 1
    },
    fileFilter: (req, file, cb) => {
        if (!file.originalname.toLowerCase().endsWith(".csv")) {
            return cb(new Error("Only CSV files are accepted"));
        }
        cb(null, true);
    }
});

function csvUpload(req, res, next) {
    upload.single("file")(req, res, (error) => {
        if (error) {
            return res.status(400).json({
                error: error.code === "LIMIT_FILE_SIZE"
                    ? "CSV file must not exceed 10 MB"
                    : error.message
            });
        }

        next();
    });
}

// =====================================
// BULK CSV CONTACT IMPORT
// =====================================

router.post("/import", csvUpload, async (req, res) => {
    if (!req.file) {
        return res.status(400).json({
            error: "Please upload a CSV file using the file field"
        });
    }

    let records;

    try {
        records = parse(req.file.buffer, {
            columns: headers => headers.map(header =>
                header.trim().toLowerCase()
            ),
            skip_empty_lines: true,
            trim: true,
            bom: true,
            relax_column_count: false,
            max_record_size: 10000
        });
    } catch (error) {
        return res.status(400).json({
            error: "Invalid CSV format or inconsistent columns"
        });
    }

    if (!records.length || !records[0].email) {
        return res.status(400).json({
            error: "CSV must contain an email column"
        });
    }

    if (records.length > 25000) {
        return res.status(400).json({
            error: "Maximum 25,000 contacts per upload"
        });
    }

    const seen = new Set();
    const valid = [];
    const rejected = [];
    let duplicates = 0;

    records.forEach((record, index) => {
        const row = index + 2;
        const email = (record.email || "").trim().toLowerCase();

        const firstName = (
            record.first_name ||
            record.username ||
            record.name ||
            ""
        ).trim();

        const lastName = (record.last_name || "").trim();
        const company = (record.company || "").trim();

        if (!email || email.length > 255 || !emailRegex.test(email)) {
            rejected.push({
                row,
                email,
                reason: "Invalid email address"
            });
            return;
        }

        if (seen.has(email)) {
            duplicates++;
            return;
        }

        seen.add(email);

        const consentStatus = (
            record.consent_status || "unknown"
        ).trim().toLowerCase();

        if (!["unknown", "subscribed", "unsubscribed"].includes(consentStatus)) {
            rejected.push({
                row,
                email,
                reason: "Invalid consent status"
            });
            return;
        }

        const consentSource = (record.consent_source || "").trim() || null;
        let consentedAt = null;

        if (consentStatus === "subscribed") {
            if (!consentSource || !record.consented_at) {
                rejected.push({
                    row,
                    email,
                    reason: "Subscribed contacts require consent source and date"
                });
                return;
            }

            const date = new Date(record.consented_at);

            if (Number.isNaN(date.getTime())) {
                rejected.push({
                    row,
                    email,
                    reason: "Invalid consent date"
                });
                return;
            }

            consentedAt = date.toISOString();
        }

        valid.push({
            email,
            first_name: firstName || null,
            last_name: lastName || null,
            company: company || null,
            consent_status: consentStatus,
            consent_source: consentSource,
            consented_at: consentedAt
        });
    });

    let imported = 0;
    let client;

    try {
        client = await pool.connect();
        await client.query("BEGIN");

        for (let i = 0; i < valid.length; i += 500) {
            const batch = valid.slice(i, i + 500);
            const values = [];
            const placeholders = [];

            batch.forEach((contact, index) => {
                const offset = index * 7;

                placeholders.push(
                    `($${offset + 1}, $${offset + 2}, $${offset + 3},
                     $${offset + 4}, $${offset + 5}, $${offset + 6},
                     $${offset + 7})`
                );

                values.push(
                    contact.email,
                    contact.first_name,
                    contact.last_name,
                    contact.company,
                    contact.consent_status,
                    contact.consent_source,
                    contact.consented_at
                );
            });

            const result = await client.query(
                `INSERT INTO contacts
                 (email, first_name, last_name, company,
                  consent_status, consent_source, consented_at)
                 VALUES ${placeholders.join(",")}
                 ON CONFLICT (LOWER(email)) DO NOTHING
                 RETURNING id`,
                values
            );

            imported += result.rowCount;
            duplicates += batch.length - result.rowCount;
        }

        await client.query("COMMIT");

        return res.json({
            message: "Contact import completed",
            total_rows: records.length,
            imported,
            duplicates,
            rejected: rejected.length,
            rejected_contacts: rejected.slice(0, 500),
            rejected_list_truncated: rejected.length > 500
        });

    } catch (error) {
        if (client) {
            await client.query("ROLLBACK").catch(() => {});
        }

        console.error("Bulk contact import error:", error.message);

        return res.status(500).json({
            error: "Contact import failed"
        });

    } finally {
        if (client) client.release();
    }
});

// =====================================
// ADD A SINGLE CONTACT
// First name and email only
// =====================================

router.post("/", async (req, res) => {
    try {
        const { first_name, email } = req.body;

        if (
            typeof first_name !== "string" ||
            !first_name.trim() ||
            typeof email !== "string" ||
            !emailRegex.test(email.trim()) ||
            email.trim().length > 255
        ) {
            return res.status(400).json({
                error: "First name and valid email are required."
            });
        }

        const result = await pool.query(
            `INSERT INTO contacts
             (first_name, email)
             VALUES ($1, $2)
             ON CONFLICT (LOWER(email)) DO NOTHING
             RETURNING *`,
            [
                first_name.trim(),
                email.trim().toLowerCase()
            ]
        );

        if (!result.rows.length) {
            return res.status(409).json({
                error: "This email already exists."
            });
        }

        return res.status(201).json({
            message: "Contact added successfully.",
            contact: result.rows[0]
        });

    } catch (error) {
        console.error("Add contact error:", error.message);

        return res.status(500).json({
            error: "Could not add contact."
        });
    }
});

// =====================================
// LIST CONTACTS
// =====================================

router.get("/", async (req, res) => {
    try {
        const page = Math.max(1, parseInt(req.query.page) || 1);

        const limit = Math.min(
            100,
            Math.max(1, parseInt(req.query.limit) || 25)
        );

        const offset = (page - 1) * limit;

        const result = await pool.query(
            `SELECT * FROM contacts
             ORDER BY created_at DESC
             LIMIT $1 OFFSET $2`,
            [limit, offset]
        );

        res.json({
            contacts: result.rows,
            page,
            limit
        });

    } catch (error) {
        console.error("Contact listing error:", error.message);

        res.status(500).json({
            error: "Could not retrieve contacts"
        });
    }
});

module.exports = router;
