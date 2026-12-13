
require("dotenv").config();

const nodemailer = require("nodemailer");

let transporter = null;

function createTransport() {
  const required = [
    "SMTP_HOST",
    "SMTP_PORT",
    "SMTP_USER",
    "SMTP_PASS"
  ];

  const missing = required.filter(
    key => !process.env[key]
  );

  if (missing.length) {
    throw new Error(
      `Missing SMTP settings: ${missing.join(", ")}`
    );
  }

  const host = process.env.SMTP_HOST.trim();
  const port = Number(process.env.SMTP_PORT);
  const secure = process.env.SMTP_SECURE === "true";

  if (!host) {
    throw new Error("SMTP_HOST cannot be empty.");
  }

  if (!Number.isInteger(port) ||
      ![465, 587, 2525].includes(port)) {
    throw new Error("Invalid SMTP port. Use 465, 587 or 2525.");
  }

  if (port === 465 && !secure) {
    throw new Error("Port 465 requires SMTP_SECURE=true.");
  }

  if (port !== 465 && secure) {
    throw new Error(
      "Ports 587 and 2525 normally require SMTP_SECURE=false."
    );
  }

  if (!transporter) {
    transporter = nodemailer.createTransport({
      pool: true,

      host,
      port,
      secure,

      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS
      },

      // Connection management
      connectionTimeout: 20000,
      greetingTimeout: 20000,
      socketTimeout: 60000,

      // SMTP connection pool
      maxConnections: 2,
      maxMessages: 100,

      // STARTTLS for non-465 connections
      requireTLS: !secure,

      // Keep certificate validation enabled
      tls: {
        rejectUnauthorized: true,
        servername: host
      },

      // Avoid unnecessary SMTP extensions
      disableFileAccess: true,
      disableUrlAccess: true
    });

    transporter.on("error", error => {
      console.error("SMTP transport error:", {
        message: error.message,
        code: error.code,
        command: error.command
      });
    });
  }

  return transporter;
}

// =====================================
// VERIFY SMTP
// =====================================

async function verifySMTP() {
  const mailer = createTransport();

  console.log("Checking Mailcow SMTP connection...");
  console.log("SMTP host:", process.env.SMTP_HOST);
  console.log("SMTP port:", process.env.SMTP_PORT);
  console.log(
    "SMTP security:",
    process.env.SMTP_SECURE === "true"
      ? "Implicit TLS"
      : "STARTTLS"
  );

  try {
    await mailer.verify();

    console.log("Mailcow SMTP connection verified.");

    return true;

  } catch (error) {
    console.error("MAILCOW SMTP CONNECTION FAILED:", {
      message: error.message,
      code: error.code,
      command: error.command,
      responseCode: error.responseCode
    });

    throw error;
  }
}

// =====================================
// CLOSE SMTP
// =====================================

function closeTransport() {
  if (transporter) {
    transporter.close();
    transporter = null;

    console.log("SMTP connections closed.");
  }
}

module.exports = {
  createTransport,
  verifySMTP,
  closeTransport
};
