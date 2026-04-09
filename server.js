const express = require("express");
const fs = require("fs");
const path = require("path");
const https = require("https");

const app = express();
const PORT = process.env.PORT || 3000;
const PREDS_FILE = path.join(__dirname, "data", "predictions.json");
const WEATHER_FILE = path.join(__dirname, "data", "weather_cache.json");

if (!fs.existsSync(path.join(__dirname, "data"))) {
  fs.mkdirSync(path.join(__dirname, "data"));
}
if (!fs.existsSync(PREDS_FILE)) fs.writeFileSync(PREDS_FILE, "[]");
if (!fs.existsSync(WEATHER_FILE)) fs.writeFileSync(WEATHER_FILE, "{}");

app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

// Fetch real weather from Open-Meteo (free, no key needed)
function fetchWeather(lat, lng) {
  return new Promise((resolve, reject) => {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}&daily=temperature_2m_max,temperature_2m_min,precipitation_sum,weathercode&temperature_unit=fahrenheit&timezone=auto&forecast_days=3`;
    https.get(url, (res) => {
      let data = "";
      res.on("data", chunk => data += chunk);
      res.on("end", () => {
        try { resolve(JSON.parse(data)); }
        catch (e) { reject(e); }
      });
    }).on("error", reject);
  });
}

// Geocode zip using nominatim
function geocodeZip(zip) {
  return new Promise((resolve, reject) => {
    const url = `https://nominatim.openstreetmap.org/search?postalcode=${zip}&country=US&format=json&limit=1`;
    const options = { headers: { "User-Agent": "WeatherPredict/1.0" } };
    https.get(url, options, (res) => {
      let data = "";
      res.on("data", chunk => data += chunk);
      res.on("end", () => {
        try {
          const results = JSON.parse(data);
          if (!results.length) return reject(new Error("Zip not found"));
          resolve({ lat: parseFloat(results[0].lat), lng: parseFloat(results[0].lon), city: results[0].display_name.split(",")[0] });
        } catch (e) { reject(e); }
      });
    }).on("error", reject);
  });
}

// WMO weather code to description
function wmoDesc(code) {
  if (code === 0) return "Clear sky";
  if (code <= 3) return "Partly cloudy";
  if (code <= 49) return "Foggy";
  if (code <= 67) return "Rainy";
  if (code <= 77) return "Snowy";
  if (code <= 82) return "Rain showers";
  if (code <= 86) return "Snow showers";
  if (code <= 99) return "Thunderstorm";
  return "Unknown";
}

// Score a prediction vs actual weather (0-100)
function scorePrediction(pred, actual) {
  let score = 0;
  let breakdown = [];

  // Temperature guess (max 40 points)
  const actualAvg = (actual.tempMax + actual.tempMin) / 2;
  const tempDiff = Math.abs(pred.tempGuess - actualAvg);
  const tempScore = Math.max(0, 40 - tempDiff * 2);
  score += tempScore;
  breakdown.push({ label: "Temperature", earned: Math.round(tempScore), max: 40, detail: `Guessed ${pred.tempGuess}°F, actual avg ${Math.round(actualAvg)}°F` });

  // Precipitation guess (max 30 points)
  const predRain = pred.rainGuess === "yes";
  const actualRain = actual.precip > 0.1;
  const rainScore = predRain === actualRain ? 30 : 0;
  score += rainScore;
  breakdown.push({ label: "Precipitation", earned: rainScore, max: 30, detail: `Guessed ${predRain ? "rain" : "no rain"}, actual: ${actualRain ? "rained" : "no rain"} (${actual.precip.toFixed(2)} in)` });

  // Condition type (max 30 points)
  const condScore = pred.condGuess.toLowerCase() === actual.condition.toLowerCase() ? 30 : (pred.condGuess.toLowerCase().includes(actual.condition.toLowerCase().split(" ")[0]) ? 15 : 0);
  score += condScore;
  breakdown.push({ label: "Conditions", earned: condScore, max: 30, detail: `Guessed "${pred.condGuess}", actual: "${actual.condition}"` });

  return { score: Math.round(score), breakdown };
}

// GET predictions (never reveal actual weather)
app.get("/api/predictions", (req, res) => {
  try {
    let preds = JSON.parse(fs.readFileSync(PREDS_FILE, "utf8"));
    // Strip actual weather from unscored predictions
    const safe = preds.map(p => {
      const copy = { ...p };
      if (!copy.scored) delete copy._actual;
      return copy;
    });
    res.json(safe);
  } catch (e) { res.json([]); }
});

// POST new prediction
app.post("/api/predictions", async (req, res) => {
  try {
    const p = req.body;
    if (!p.zipcode || !p.tempGuess || !p.condGuess || !p.rainGuess) {
      return res.status(400).json({ error: "Missing fields" });
    }

    // Geocode
    let geo;
    try { geo = await geocodeZip(p.zipcode); }
    catch (e) { return res.status(400).json({ error: "Zipcode not found" }); }

    // Fetch actual weather (hidden from user)
    let weatherData;
    try { weatherData = await fetchWeather(geo.lat, geo.lng); }
    catch (e) { return res.status(500).json({ error: "Could not fetch weather data" }); }

    const today = weatherData.daily;
    const actual = {
      tempMax: today.temperature_2m_max[0],
      tempMin: today.temperature_2m_min[0],
      precip: today.precipitation_sum[0],
      condition: wmoDesc(today.weathercode[0])
    };

    p.id = Date.now().toString();
    p.createdAt = Date.now();
    p.city = geo.city;
    p.time = new Date().toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    p._actual = actual; // hidden until scored
    p.scored = false;

    // Auto-score after 12 hours (next day)
    p.scoreAfter = Date.now() + 12 * 60 * 60 * 1000;

    let preds = [];
    try { preds = JSON.parse(fs.readFileSync(PREDS_FILE, "utf8")); } catch (_) {}

    // Rate limit: 1 prediction per zip per 12 hours
    const twelveHrsAgo = Date.now() - 12 * 60 * 60 * 1000;
    const recent = preds.find(x => x.zipcode === p.zipcode && x.createdAt > twelveHrsAgo && x.predictor?.toLowerCase() === (p.predictor||'').toLowerCase());
    if (recent) return res.status(429).json({ error: "You already made a prediction for this area in the last 12 hours." });

    preds.unshift(p);
    if (preds.length > 300) preds.length = 300;
    fs.writeFileSync(PREDS_FILE, JSON.stringify(preds));

    // Return without actual weather
    const safe = { ...p };
    delete safe._actual;
    res.json(safe);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST score a prediction (reveal actual weather)
app.post("/api/predictions/:id/score", (req, res) => {
  try {
    let preds = JSON.parse(fs.readFileSync(PREDS_FILE, "utf8"));
    const pred = preds.find(p => p.id === req.params.id);
    if (!pred) return res.status(404).json({ error: "Prediction not found" });
    if (pred.scored) return res.json(pred);

    // Can only score after scoreAfter time
    if (Date.now() < pred.scoreAfter) {
      const minsLeft = Math.ceil((pred.scoreAfter - Date.now()) / 60000);
      return res.status(400).json({ error: `Predictions can be scored after 12 hours. ${minsLeft} minutes remaining.` });
    }

    const result = scorePrediction(pred, pred._actual);
    pred.scored = true;
    pred.score = result.score;
    pred.breakdown = result.breakdown;
    pred.actual = pred._actual; // now revealed

    fs.writeFileSync(PREDS_FILE, JSON.stringify(preds));
    res.json(pred);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Leaderboard
app.get("/api/leaderboard", (req, res) => {
  try {
    const preds = JSON.parse(fs.readFileSync(PREDS_FILE, "utf8"));
    const scored = preds.filter(p => p.scored && p.predictor);
    const byUser = {};
    scored.forEach(p => {
      const u = p.predictor;
      if (!byUser[u]) byUser[u] = { name: u, total: 0, count: 0 };
      byUser[u].total += p.score;
      byUser[u].count++;
    });
    const board = Object.values(byUser)
      .map(u => ({ ...u, avg: Math.round(u.total / u.count) }))
      .sort((a, b) => b.avg - a.avg)
      .slice(0, 10);
    res.json(board);
  } catch (e) { res.json([]); }
});

app.listen(PORT, () => console.log(`WeatherPredict running on port ${PORT}`));
