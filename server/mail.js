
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

  const port = Number(process.env.SMTP_PORT);

  if (![25, 465, 587, 2525].includes(port)) {
    throw new Error("Invalid SMTP port.");
  }

  const secure = process.env.SMTP_SECURE === "true";

  if (port === 465 && !secure) {
    throw new Error("SMTP port 465 requires SMTP_SECURE=true.");
  }

  if (port === 587 && secure) {
    throw new Error("SMTP port 587 normally requires SMTP_SECURE=false.");
  }

  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port,
      secure,

      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS
      },

      connectionTimeout: 20000,
      greetingTimeout: 20000,
      socketTimeout: 60000,

      pool: true,
      maxConnections: 3,
      maxMessages: 100,

      tls: {
        rejectUnauthorized: true
      }
    });
  }

  return transporter;
}

async function verifySMTP() {
  const mailer = createTransport();

  await mailer.verify();

  console.log("Mailcow SMTP connection verified.");

  return true;
}

function closeTransport() {
  if (transporter) {
    transporter.close();
    transporter = null;
  }
}

module.exports = {
  createTransport,
  verifySMTP,
  closeTransport
};
