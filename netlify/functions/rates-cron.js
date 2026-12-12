/* Runs on the schedule in netlify.toml (4 pm and 6 pm India time). Saves today's NEPA and NECC rates. */
const { cronRates } = require("./farm.js");
exports.handler = async () => {
  try { const r = await cronRates(); console.log("rates", JSON.stringify(r)); return { statusCode: 200, body: JSON.stringify(r) }; }
  catch (e) { console.error("rates failed", e && (e.msg || e.message || e)); return { statusCode: 500, body: String((e && (e.msg || e.message)) || e) }; }
};
