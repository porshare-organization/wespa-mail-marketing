
const jwt = require("jsonwebtoken");

module.exports = function authenticateToken(req, res, next) {
  const authorization = req.headers.authorization;

  if (!authorization || !authorization.startsWith("Bearer ")) {
    return res.status(401).json({
      error: "Authentication required."
    });
  }

  try {
    const token = authorization.slice(7);

    req.user = jwt.verify(token, process.env.JWT_SECRET);

    next();
  } catch {
    return res.status(401).json({
      error: "Invalid or expired token."
    });
  }
};
