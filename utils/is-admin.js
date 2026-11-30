const jwt = require("jsonwebtoken");

module.exports = (req, res, next) => {
  const authHeader = req.get("Authorization");
  if (!authHeader) {
    const error = new Error("Not authenticated!");
    error.title = "Not Authorized!";
    error.statusCode = 401;
    throw error;
  }
  const token = authHeader.match(/^Bearer (\S+)$/i)?.[1];
  const secret = process.env.REPORT_JWT_SECRET;
  if (!secret || secret.length < 32) return res.status(503).json({ msg: "Report sign-in is not configured." });
  let decodedToken;
  try {
    decodedToken = jwt.verify(token, secret, { audience: "report-inventory", algorithms: ["HS256"] });
  } catch (err) {
    err.statusCode = 401;
    throw err;
  }

  if (!decodedToken?.tokens || !Number.isFinite(decodedToken.exp)) {
    const error = new Error("Not authenticated!");
    error.title = "Not Authorized!";
    error.statusCode = 401;
    throw error;
  }

  req.tokens = decodedToken.tokens;
  next();
};
