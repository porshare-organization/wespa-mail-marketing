
const express = require("express");
const multer = require("multer");
const { parse } = require("csv-parse/sync");
const router = express.Router();
const pool = require("./db");

const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const VALID_CONSENT_STATUSES = ["unknown", "subscribed", "unsubscribed"];
const MAX_CSV_SIZE = 10 * 1024 * 1024;
const MAX_CSV_ROWS = 25000;

function normalizeEmail(value) {
    return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function validEmail(email) {
    return (
        typeof email === "string" &&
        email.length <= 255 &&
        emailRegex.test(email)
    );
}

function parseConsentDate(value) {
    if (!value) return null;

    const date = new Date(value);

    if (Number.isNaN(date.getTime())) return null;
    if (date.getTime() > Date.now()) return null;

    return date.toISOString();
}

function cleanText(value, maxLength = 255) {
    if (typeof value !== "string") return null;

    const cleaned = value.trim();
    if (!cleaned) return null;

    return cleaned.slice(0, maxLength);
}

// =====================================
// CSV UPLOAD CONFIGURATION
// =====================================

const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: MAX_CSV_SIZE,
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
// CSV CONTACT IMPORT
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
            columns: headers =>
                headers.map(header => header.trim().toLowerCase()),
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

    if (records.length > MAX_CSV_ROWS) {
        return res.status(400).json({
            error: `Maximum ${MAX_CSV_ROWS} contacts per upload`
        });
    }

    const seen = new Set();
    const valid = [];
    const rejected = [];
    let duplicates = 0;

    records.forEach((record, index) => {
        const row = index + 2;
        const email = normalizeEmail(record.email);

        if (!validEmail(email)) {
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

        const consentStatus = (
            record.consent_status || "unknown"
        ).trim().toLowerCase();

        if (!VALID_CONSENT_STATUSES.includes(consentStatus)) {
            rejected.push({
                row,
                email,
                reason: "Invalid consent status"
            });
            return;
        }

        const consentSource = cleanText(record.consent_source, 500);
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

            consentedAt = parseConsentDate(record.consented_at);

            if (!consentedAt) {
                rejected.push({
                    row,
                    email,
                    reason: "Invalid or future consent date"
                });
                return;
            }
        }

        seen.add(email);

        valid.push({
            email,
            first_name: cleanText(
                record.first_name || record.username || record.name,
                150
            ),
            last_name: cleanText(record.last_name, 150),
            company: cleanText(record.company, 255),
            consent_status: consentStatus,
            consent_source: consentStatus === "subscribed"
                ? consentSource
                : null,
            consented_at: consentedAt
        });
    });

    let client;
    let imported = 0;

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
// Consent defaults to unknown.
// Subscribed requires genuine consent evidence.
// =====================================

router.post("/", async (req, res) => {
    try {
        const {
            first_name,
            last_name,
            company,
            email,
            consent_status,
            consent_source,
            consented_at
        } = req.body || {};

        const normalizedEmail = normalizeEmail(email);
        const firstName = cleanText(first_name, 150);

        if (!firstName) {
            return res.status(400).json({
                error: "First name is required."
            });
        }

        if (!validEmail(normalizedEmail)) {
            return res.status(400).json({
                error: "Please enter a valid email address."
            });
        }

        const status = (
            consent_status || "unknown"
        ).toString().trim().toLowerCase();

        if (!VALID_CONSENT_STATUSES.includes(status)) {
            return res.status(400).json({
                error: "Invalid consent status."
            });
        }

        let source = null;
        let date = null;

        if (status === "subscribed") {
            source = cleanText(consent_source, 500);

            if (!source || !consented_at) {
                return res.status(400).json({
                    error: "To mark a contact subscribed, provide the genuine consent source and date."
                });
            }

            date = parseConsentDate(consented_at);

            if (!date) {
                return res.status(400).json({
                    error: "Please provide a valid consent date that is not in the future."
                });
            }
        }

        const result = await pool.query(
            `INSERT INTO contacts
             (
                first_name,
                last_name,
                company,
                email,
                consent_status,
                consent_source,
                consented_at
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (LOWER(email)) DO NOTHING
             RETURNING *`,
            [
                firstName,
                cleanText(last_name, 150),
                cleanText(company, 255),
                normalizedEmail,
                status,
                source,
                date
            ]
        );

        if (!result.rows.length) {
            return res.status(409).json({
                error: "This email already exists. The existing contact was not changed."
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
// LIST CONTACTS WITH PAGINATION
// =====================================

router.get("/", async (req, res) => {
    try {
        const requestedPage = parseInt(req.query.page, 10);
        const requestedLimit = parseInt(req.query.limit, 10);

        const page = Number.isInteger(requestedPage) && requestedPage > 0
            ? requestedPage
            : 1;

        const limit = Number.isInteger(requestedLimit) && requestedLimit > 0
            ? Math.min(100, requestedLimit)
            : 25;

        const offset = (page - 1) * limit;

        const [contactsResult, countResult] = await Promise.all([
            pool.query(
                `SELECT *
                 FROM contacts
                 ORDER BY created_at DESC
                 LIMIT $1 OFFSET $2`,
                [limit, offset]
            ),

            pool.query(
                `SELECT COUNT(*)::int AS total
                 FROM contacts`
            )
        ]);

        const total = countResult.rows[0].total;

        return res.json({
            contacts: contactsResult.rows,
            page,
            limit,
            total,
            total_pages: Math.ceil(total / limit)
        });

    } catch (error) {
        console.error("Contact listing error:", error.message);

        return res.status(500).json({
            error: "Could not retrieve contacts"
        });
    }
});

module.exports = router;
