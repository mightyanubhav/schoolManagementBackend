import jwt from "jsonwebtoken";

// Pin the algorithm so tokens signed any other way (e.g. "none") are rejected.
const ALGORITHM = "HS256";

export const sign = (payload) =>
  jwt.sign(payload, process.env.JWT_SECRET, { algorithm: ALGORITHM, expiresIn: process.env.JWT_EXPIRES || "7d" });

export const verify = (token) => jwt.verify(token, process.env.JWT_SECRET, { algorithms: [ALGORITHM] });
