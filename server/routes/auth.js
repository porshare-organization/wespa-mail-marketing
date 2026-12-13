
const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const pool = require("../db");

const router = express.Router();

function createToken(user) {
  if (!process.env.JWT_SECRET) {
    throw new Error("JWT_SECRET is not configured");
  }

  return jwt.sign(
    {
      id: user.id,
      email: user.email,
      role: user.role
    },
    process.env.JWT_SECRET,
    { expiresIn: "2h" }
  );
}

// Register the FIRST administrator only.
router.post("/register", async (req, res) => {
  const client = await pool.connect();

  try {
    const { name, email, password } = req.body;

    if (
      typeof name !== "string" ||
      typeof email !== "string" ||
      typeof password !== "string" ||
      !name.trim() ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      password.length < 12 ||
      password.length > 128
    ) {
      return res.status(400).json({
        error: "Provide a valid name, email and password of 12–128 characters."
      });
    }

    await client.query("BEGIN");

    // Serialize registration attempts.
    await client.query(
      "SELECT pg_advisory_xact_lock(741852963)"
    );

    const existing = await client.query(
      "SELECT id FROM users LIMIT 1"
    );

    if (existing.rowCount > 0) {
      await client.query("ROLLBACK");
      return res.status(403).json({
        error: "Administrator registration is already closed."
      });
    }

    const passwordHash = await bcrypt.hash(password, 12);

    const result = await client.query(
      `INSERT INTO users (name, email, password_hash, role)
       VALUES ($1, $2, $3, 'admin')
       RETURNING id, name, email, role`,
      [name.trim(), email.trim().toLowerCase(), passwordHash]
    );

    await client.query("COMMIT");

    const user = result.rows[0];

    res.status(201).json({
      message: "Administrator created successfully.",
      user,
      token: createToken(user)
    });

  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Registration error:", error.message);

    res.status(500).json({
      error: "Registration failed."
    });
  } finally {
    client.release();
  }
});

// Administrator login.
router.post("/login", async (req, res) => {
  try {
    const { email, password } = req.body;

    if (
      typeof email !== "string" ||
      typeof password !== "string" ||
      password.length > 128
    ) {
      return res.status(400).json({
        error: "Invalid email or password."
      });
    }

    const result = await pool.query(
      `SELECT id, name, email, password_hash, role
       FROM users
       WHERE LOWER(email) = LOWER($1)`,
      [email.trim()]
    );

    const user = result.rows[0];

    if (
      !user ||
      !(await bcrypt.compare(password, user.password_hash))
    ) {
      return res.status(401).json({
        error: "Invalid email or password."
      });
    }

    const token = createToken(user);

    res.json({
      message: "Login successful.",
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role
      },
      token
    });

  } catch (error) {
    console.error("Login error:", error.message);

    res.status(500).json({
      error: "Login failed."
    });
  }
});

module.exports = router;
