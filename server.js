
const express = require("express");
const crypto = require("crypto");
const cors = require("cors");
const { createClient } = require("@supabase/supabase-js");

const app = express();

const PORT = process.env.PORT || 3000;
const PRICE = 1200;
const PRICE_KOBO = PRICE * 100;
const CURRENCY = "NGN";

const BASE_URL = (
  process.env.RENDER_EXTERNAL_URL ||
  "https://kent-stream.onrender.com"
).replace(/\/$/, "");

const CALLBACK_URL =
  process.env.PAYSTACK_CALLBACK_URL ||
  `${BASE_URL}/api/paystack/callback`;

const PAYSTACK_API = "https://api.paystack.co";
const TMDB_API_BASE = "https://api.themoviedb.org/3";
const TMDB_IMAGE_BASE = "https://image.tmdb.org/t/p";
const VIDY_BASE_URL = "https://vidy.st";
const VIDY_PLAYER_COLOR = "E50920";

app.use(cors({
  origin: true,
  methods: ["GET", "POST", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "Accept"],
}));

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const required = [
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "PAYSTACK_SECRET_KEY",
  "TMDB_READ_ACCESS_TOKEN",
];

for (const key of required) {
  if (!process.env[key]) {
    console.error(`Missing environment variable: ${key}`);
  }
}

if (typeof fetch !== "function") {
  throw new Error("Node.js 18 or newer is required.");
}

// ==================================================
// GENERAL HELPERS
// ==================================================

function isValidPositiveNumber(value) {
  return /^\d+$/.test(String(value)) && Number(value) > 0;
}

function getPage(req) {
  const page = Number.parseInt(req.query.page || "1", 10);

  if (!Number.isInteger(page) || page < 1 || page > 500) {
    return 1;
  }

  return page;
}

function sendError(res, error, label) {
  console.error(`${label}:`, error);

  return res.status(error.statusCode || 503).json({
    success: false,
    error: error.message || "Service temporarily unavailable.",
  });
}

// ==================================================
// AUTHENTICATE KENT USER
// ==================================================

async function getAuthenticatedUser(req) {
  const authorization = req.headers.authorization || "";

  if (!authorization.startsWith("Bearer ")) {
    return null;
  }

  const token = authorization.substring(7);

  const { data, error } = await supabase.auth.getUser(token);

  if (error || !data?.user) {
    return null;
  }

  return data.user;
}

// ==================================================
// PAYSTACK
// ==================================================

async function paystackRequest(endpoint, options = {}) {
  const response = await fetch(
    `${PAYSTACK_API}${endpoint}`,
    {
      ...options,
      headers: {
        Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
        "Content-Type": "application/json",
        ...(options.headers || {}),
      },
    }
  );

  const responseText = await response.text();
  let result;

  try {
    result = JSON.parse(responseText);
  } catch {
    throw new Error("Invalid response from Paystack.");
  }

  if (!response.ok || result.status !== true) {
    console.error("Paystack API error:", {
      httpStatus: response.status,
      message: result.message,
    });

    throw new Error(result.message || "Paystack request failed.");
  }

  return result.data;
}

async function verifyWithPaystack(reference) {
  return await paystackRequest(
    `/transaction/verify/${encodeURIComponent(reference)}`
  );
}

function validatePaystackPayment(payment, pending) {
  if (!payment || payment.status !== "success") {
    throw new Error("Payment was not successful.");
  }

  if (payment.reference !== pending.reference) {
    throw new Error("Payment reference mismatch.");
  }

  if (payment.currency !== CURRENCY) {
    throw new Error("Payment currency mismatch.");
  }

  const requestedAmount = Number(
    payment.requested_amount ?? payment.amount
  );

  if (requestedAmount !== PRICE_KOBO) {
    throw new Error("Payment amount does not match ₦1,200.");
  }

  if (
    payment.metadata?.user_id &&
    payment.metadata.user_id !== pending.user_id
  ) {
    throw new Error("Payment user mismatch.");
  }

  if (
    payment.customer?.email &&
    pending.email &&
    payment.customer.email.toLowerCase() !==
      pending.email.toLowerCase()
  ) {
    throw new Error("Payment email mismatch.");
  }

  if (!payment.id) {
    throw new Error("Paystack transaction ID is missing.");
  }

  return true;
}

async function activateVerifiedPayment(payment, pending) {
  validatePaystackPayment(payment, pending);

  const { data: activated, error } = await supabase.rpc(
    "activate_kent_stream_paystack_payment",
    {
      p_transaction_id: String(payment.id),
      p_user_id: pending.user_id,
      p_reference: pending.reference,
      p_amount: PRICE,
      p_currency: CURRENCY,
    }
  );

  if (error) {
    console.error("Subscription activation RPC error:", error);
    throw error;
  }

  if (activated !== true) {
    throw new Error("Subscription activation was not confirmed.");
  }

  const { error: updateError } = await supabase
    .from("paystack_pending_payments")
    .update({
      status: "paid",
      transaction_id: String(payment.id),
    })
    .eq("reference", pending.reference)
    .eq("user_id", pending.user_id);

  if (updateError) {
    console.error("Pending payment update error:", updateError);
    throw updateError;
  }

  console.log("KENT STREAM SUBSCRIPTION ACTIVATED:", {
    user_id: pending.user_id,
    reference: pending.reference,
    transaction_id: payment.id,
  });

  return true;
}

// ==================================================
// HOME AND HEALTH
// ==================================================

app.get("/", (req, res) => {
  res.json({
    name: "KENT STREAM API",
    payment_gateway: "Paystack",
    catalogue: "TMDB",
    playback_provider: "Vidy",
    status: "running",
  });
});

app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    payment_gateway: "Paystack",
    catalogue: "TMDB",
    playback_provider: "Vidy",
  });
});

// ==================================================
// INTERNATIONAL PRICING
// ==================================================

const COUNTRY_CURRENCIES = {
  NG: "NGN",
  US: "USD",
  GB: "GBP",
  CA: "CAD",
  GH: "GHS",
  ZA: "ZAR",
  DE: "EUR",
  FR: "EUR",
  IT: "EUR",
  ES: "EUR",
  NL: "EUR",
  IE: "EUR",
  PT: "EUR",
  BE: "EUR",
  AT: "EUR",
  FI: "EUR",
  GR: "EUR",
};

let exchangeRatesCache = null;
let exchangeRatesCacheTime = 0;

async function getExchangeRates() {
  const now = Date.now();

  if (
    exchangeRatesCache &&
    now - exchangeRatesCacheTime < 60 * 60 * 1000
  ) {
    return exchangeRatesCache;
  }

  const response = await fetch(
    "https://open.er-api.com/v6/latest/NGN"
  );

  if (!response.ok) {
    throw new Error("Unable to retrieve exchange rates.");
  }

  const result = await response.json();

  if (result.result !== "success" || !result.rates) {
    throw new Error("Invalid exchange-rate response.");
  }

  exchangeRatesCache = result.rates;
  exchangeRatesCacheTime = now;

  return exchangeRatesCache;
}

app.get("/api/pricing", async (req, res) => {
  try {
    const country = String(
      req.query.country || "NG"
    ).toUpperCase();

    const displayCurrency =
      COUNTRY_CURRENCIES[country] || "NGN";

    if (displayCurrency === "NGN") {
      return res.json({
        country,
        display_currency: "NGN",
        display_amount: PRICE,
        display_price: "₦1,200",
        charge_currency: "NGN",
        charge_amount: PRICE,
        estimated: false,
        notice: "You will be charged ₦1,200 through Paystack.",
      });
    }

    const rates = await getExchangeRates();
    const rate = Number(rates[displayCurrency]);

    if (!rate || !Number.isFinite(rate)) {
      throw new Error("Currency exchange rate unavailable.");
    }

    const amount = PRICE * rate;

    const formatted = new Intl.NumberFormat("en", {
      style: "currency",
      currency: displayCurrency,
      maximumFractionDigits: 2,
    }).format(amount);

    return res.json({
      country,
      display_currency: displayCurrency,
      display_amount: Number(amount.toFixed(2)),
      display_price: formatted,
      charge_currency: "NGN",
      charge_amount: PRICE,
      estimated: true,
      notice:
        `Estimated local price. Paystack will charge ₦1,200 in NGN. ` +
        `Your bank or card provider may apply its own exchange rate and fees.`,
    });
  } catch (error) {
    console.error("Pricing error:", error);

    return res.status(503).json({
      error: "Unable to load international pricing.",
    });
  }
});

// ==================================================
// PREPARE PAYSTACK PAYMENT
// ==================================================

app.post(
  "/api/paystack/prepare",
  express.json(),
  async (req, res) => {
    try {
      const user = await getAuthenticatedUser(req);

      if (!user) {
        return res.status(401).json({
          error: "Please sign in first.",
        });
      }

      if (!user.email) {
        return res.status(400).json({
          error: "Your account needs an email address.",
        });
      }

      const reference =
        `KENT-${user.id}-${crypto.randomUUID()}`;

      const { error: insertError } = await supabase
        .from("paystack_pending_payments")
        .insert({
          reference,
          user_id: user.id,
          email: user.email,
          amount: PRICE,
          currency: CURRENCY,
          status: "pending",
        });

      if (insertError) {
        console.error("Pending payment creation error:", insertError);

        return res.status(500).json({
          error: "Unable to prepare payment.",
        });
      }

      const payment = await paystackRequest(
        "/transaction/initialize",
        {
          method: "POST",
          body: JSON.stringify({
            email: user.email,
            amount: PRICE_KOBO,
            currency: CURRENCY,
            reference,
            callback_url: CALLBACK_URL,
            metadata: {
              user_id: user.id,
              product: "KENT STREAM Monthly Subscription",
            },
          }),
        }
      );

      return res.json({
        status: "success",
        authorization_url: payment.authorization_url,
        access_code: payment.access_code,
        reference: payment.reference,
        amount: PRICE,
        currency: CURRENCY,
      });
    } catch (error) {
      console.error("Payment preparation error:", error);

      return res.status(500).json({
        error: "Payment preparation failed. Please try again.",
      });
    }
  }
);

// ==================================================
// VERIFY PAYSTACK PAYMENT
// ==================================================

app.post(
  "/api/paystack/verify",
  express.json(),
  async (req, res) => {
    try {
      const user = await getAuthenticatedUser(req);

      if (!user) {
        return res.status(401).json({
          error: "Please sign in first.",
        });
      }

      const reference = req.body?.reference;

      if (typeof reference !== "string" || !reference.trim()) {
        return res.status(400).json({
          error: "Payment reference is required.",
        });
      }

      const { data: pending, error: pendingError } =
        await supabase
          .from("paystack_pending_payments")
          .select("*")
          .eq("reference", reference)
          .eq("user_id", user.id)
          .maybeSingle();

      if (pendingError) throw pendingError;

      if (!pending) {
        return res.status(404).json({
          error: "Payment reference not found.",
        });
      }

      if (pending.status === "paid") {
        return res.json({
          status: "success",
          paid: true,
          message: "Subscription payment already confirmed.",
        });
      }

      const payment = await verifyWithPaystack(reference);

      await activateVerifiedPayment(payment, pending);

      return res.json({
        status: "success",
        paid: true,
        message: "Payment verified and activated.",
      });
    } catch (error) {
      console.error("Payment verification error:", error);

      return res.status(400).json({
        error: "Payment could not be verified. Please try again.",
      });
    }
  }
);

// ==================================================
// RECOVER SUCCESSFUL PAYMENTS
// ==================================================

app.post(
  "/api/paystack/recover",
  express.json(),
  async (req, res) => {
    try {
      const user = await getAuthenticatedUser(req);

      if (!user) {
        return res.status(401).json({
          error: "Please sign in first.",
        });
      }

      const { data: pendingPayments, error } = await supabase
        .from("paystack_pending_payments")
        .select("*")
        .eq("user_id", user.id)
        .eq("status", "pending")
        .order("created_at", { ascending: false })
        .limit(10);

      if (error) throw error;

      let recovered = false;

      for (const pending of pendingPayments || []) {
        try {
          const payment = await verifyWithPaystack(pending.reference);

          if (payment.status === "success") {
            await activateVerifiedPayment(payment, pending);
            recovered = true;
            break;
          }
        } catch (verificationError) {
          console.error(
            "Payment recovery attempt failed:",
            verificationError.message
          );
        }
      }

      return res.json({
        status: "success",
        recovered,
        message: recovered
          ? "Your subscription payment has been recovered."
          : "No successful pending payment was found.",
      });
    } catch (error) {
      console.error("Payment recovery error:", error);

      return res.status(500).json({
        error: "Unable to recover payment right now.",
      });
    }
  }
);

// ==================================================
// PAYSTACK WEBHOOK
// ==================================================

app.post(
  "/api/paystack/webhook",
  express.raw({ type: "application/json" }),
  async (req, res) => {
    try {
      const signature = req.headers["x-paystack-signature"];

      if (!signature || !process.env.PAYSTACK_SECRET_KEY) {
        return res.status(401).json({
          error: "Invalid webhook signature.",
        });
      }

      const expectedSignature = crypto
        .createHmac("sha512", process.env.PAYSTACK_SECRET_KEY)
        .update(req.body)
        .digest("hex");

      const received = Buffer.from(String(signature), "hex");
      const expected = Buffer.from(expectedSignature, "hex");

      if (
        received.length !== expected.length ||
        !crypto.timingSafeEqual(received, expected)
      ) {
        return res.status(401).json({
          error: "Invalid webhook signature.",
        });
      }

      const event = JSON.parse(req.body.toString("utf8"));

      if (event.event !== "charge.success") {
        return res.status(200).json({
          received: true,
          ignored: true,
        });
      }

      const reference = event.data?.reference;

      if (!reference) {
        return res.status(200).json({ received: true });
      }

      const payment = await verifyWithPaystack(reference);

      const { data: pending, error } = await supabase
        .from("paystack_pending_payments")
        .select("*")
        .eq("reference", reference)
        .maybeSingle();

      if (error) throw error;

      if (!pending) {
        console.error("Webhook pending payment not found:", reference);

        return res.status(404).json({
          error: "Pending payment not found.",
        });
      }

      if (pending.status === "paid") {
        return res.status(200).json({
          received: true,
          activated: true,
        });
      }

      await activateVerifiedPayment(payment, pending);

      return res.status(200).json({
        received: true,
        activated: true,
      });
    } catch (error) {
      console.error("Paystack webhook error:", error);

      return res.status(500).json({
        error: "Webhook processing failed.",
      });
    }
  }
);

// ==================================================
// PAYSTACK CALLBACK PAGE
// ==================================================

app.get("/api/paystack/callback", (req, res) => {
  res.send(`
    <!DOCTYPE html>
    <html>
      <head>
        <title>KENT STREAM Payment</title>
        <meta name="viewport" content="width=device-width, initial-scale=1">
      </head>
      <body style="
        background:#080808;
        color:white;
        font-family:Arial,sans-serif;
        text-align:center;
        padding:60px 20px;
      ">
        <h1 style="color:#E50920">KENT STREAM</h1>
        <h2>Payment received</h2>
        <p>Your transaction is being verified.</p>
        <p>Return to the KENT STREAM app to check your subscription.</p>
      </body>
    </html>
  `);
});

// ==================================================
// TMDB CATALOGUE
// ==================================================

const TMDB_CACHE_TTL = 15 * 60 * 1000;
const tmdbCache = new Map();

async function tmdbRequest(endpoint, params = {}) {
  const token = process.env.TMDB_READ_ACCESS_TOKEN;

  if (!token) {
    const error = new Error("TMDB token is not configured.");
    error.statusCode = 503;
    throw error;
  }

  const url = new URL(`${TMDB_API_BASE}${endpoint}`);

  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") {
      url.searchParams.set(key, String(value));
    }
  }

  const cacheKey = url.toString();
  const cached = tmdbCache.get(cacheKey);

  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    },
  });

  if (!response.ok) {
    const responseText = await response.text();

    console.error("TMDB request failed:", {
      status: response.status,
      endpoint,
      response: responseText.slice(0, 300),
    });

    const error = new Error(
      response.status === 401
        ? "TMDB authentication failed. Check your Render token."
        : "TMDB catalogue request failed."
    );

    error.statusCode = response.status === 401 ? 502 : 503;
    throw error;
  }

  const data = await response.json();

  tmdbCache.set(cacheKey, {
    data,
    expiresAt: Date.now() + TMDB_CACHE_TTL,
  });

  if (tmdbCache.size > 500) {
    const firstKey = tmdbCache.keys().next().value;
    if (firstKey) tmdbCache.delete(firstKey);
  }

  return data;
}

function formatCatalogItems(items, forcedType = null) {
  return (items || [])
    .filter((item) => {
      const type = forcedType || item.media_type;
      return type === "movie" || type === "tv";
    })
    .map((item) => {
      const mediaType =
        forcedType ||
        item.media_type ||
        (item.title ? "movie" : "tv");

      return {
        tmdb_id: item.id,
        media_type: mediaType,
        title: item.title || item.name || "",
        original_title:
          item.original_title || item.original_name || "",
        overview: item.overview || "",
        poster_url: item.poster_path
          ? `${TMDB_IMAGE_BASE}/w500${item.poster_path}`
          : null,
        backdrop_url: item.backdrop_path
          ? `${TMDB_IMAGE_BASE}/w1280${item.backdrop_path}`
          : null,
        release_date:
          item.release_date || item.first_air_date || null,
        rating: item.vote_average ?? null,
        genre_ids: item.genre_ids || [],
        vidy_path: mediaType === "movie"
          ? `/movie/${item.id}`
          : `/tv/${item.id}/1/1`,
      };
    });
}

// TRENDING
app.get("/api/catalog/trending", async (req, res) => {
  try {
    const window = req.query.window === "day" ? "day" : "week";

    const data = await tmdbRequest(`/trending/all/${window}`, {
      language: "en-US",
      page: getPage(req),
    });

    return res.json({
      success: true,
      page: data.page,
      total_pages: data.total_pages,
      results: formatCatalogItems(data.results),
    });
  } catch (error) {
    return sendError(res, error, "Trending error");
  }
});

// POPULAR MOVIES
app.get("/api/catalog/movies/popular", async (req, res) => {
  try {
    const data = await tmdbRequest("/movie/popular", {
      language: "en-US",
      page: getPage(req),
    });

    return res.json({
      success: true,
      page: data.page,
      total_pages: data.total_pages,
      results: formatCatalogItems(data.results, "movie"),
    });
  } catch (error) {
    return sendError(res, error, "Popular movies error");
  }
});

// POPULAR TV
app.get("/api/catalog/tv/popular", async (req, res) => {
  try {
    const data = await tmdbRequest("/tv/popular", {
      language: "en-US",
      page: getPage(req),
    });

    return res.json({
      success: true,
      page: data.page,
      total_pages: data.total_pages,
      results: formatCatalogItems(data.results, "tv"),
    });
  } catch (error) {
    return sendError(res, error, "Popular TV error");
  }
});

// UPCOMING MOVIES
app.get("/api/catalog/movies/upcoming", async (req, res) => {
  try {
    const data = await tmdbRequest("/movie/upcoming", {
      language: "en-US",
      page: getPage(req),
    });

    return res.json({
      success: true,
      page: data.page,
      total_pages: data.total_pages,
      results: formatCatalogItems(data.results, "movie"),
    });
  } catch (error) {
    return sendError(res, error, "Upcoming movies error");
  }
});

// SEARCH MOVIES AND TV
app.get("/api/catalog/search", async (req, res) => {
  try {
    const query = String(req.query.q || "").trim();

    if (!query) {
      return res.status(400).json({
        success: false,
        error: "Enter a movie or series name.",
      });
    }

    if (query.length > 150) {
      return res.status(400).json({
        success: false,
        error: "Search text is too long.",
      });
    }

    const data = await tmdbRequest("/search/multi", {
      query,
      language: "en-US",
      page: getPage(req),
      include_adult: false,
    });

    return res.json({
      success: true,
      page: data.page,
      total_pages: data.total_pages,
      results: formatCatalogItems(data.results),
    });
  } catch (error) {
    return sendError(res, error, "Search error");
  }
});

// GENRES
app.get("/api/catalog/genres", async (req, res) => {
  try {
    const [movies, series] = await Promise.all([
      tmdbRequest("/genre/movie/list", { language: "en-US" }),
      tmdbRequest("/genre/tv/list", { language: "en-US" }),
    ]);

    return res.json({
      success: true,
      movies: movies.genres || [],
      series: series.genres || [],
    });
  } catch (error) {
    return sendError(res, error, "Genres error");
  }
});

// MOVIE DETAILS
app.get("/api/catalog/movie/:id", async (req, res) => {
  try {
    const id = String(req.params.id);

    if (!isValidPositiveNumber(id)) {
      return res.status(400).json({
        success: false,
        error: "Valid TMDB movie ID required.",
      });
    }

    const data = await tmdbRequest(`/movie/${id}`, {
      language: "en-US",
    });

    return res.json({
      success: true,
      tmdb_id: data.id,
      media_type: "movie",
      title: data.title,
      overview: data.overview || "",
      poster_url: data.poster_path
        ? `${TMDB_IMAGE_BASE}/w500${data.poster_path}`
        : null,
      backdrop_url: data.backdrop_path
        ? `${TMDB_IMAGE_BASE}/w1280${data.backdrop_path}`
        : null,
      release_date: data.release_date || null,
      runtime: data.runtime || null,
      rating: data.vote_average ?? null,
      genres: data.genres || [],
      vidy_path: `/movie/${data.id}`,
    });
  } catch (error) {
    return sendError(res, error, "Movie details error");
  }
});

// TV DETAILS
app.get("/api/catalog/tv/:id", async (req, res) => {
  try {
    const id = String(req.params.id);

    if (!isValidPositiveNumber(id)) {
      return res.status(400).json({
        success: false,
        error: "Valid TMDB TV ID required.",
      });
    }

    const data = await tmdbRequest(`/tv/${id}`, {
      language: "en-US",
    });

    return res.json({
      success: true,
      tmdb_id: data.id,
      media_type: "tv",
      title: data.name,
      overview: data.overview || "",
      poster_url: data.poster_path
        ? `${TMDB_IMAGE_BASE}/w500${data.poster_path}`
        : null,
      backdrop_url: data.backdrop_path
        ? `${TMDB_IMAGE_BASE}/w1280${data.backdrop_path}`
        : null,
      first_air_date: data.first_air_date || null,
      rating: data.vote_average ?? null,
      genres: data.genres || [],
      seasons: (data.seasons || []).map((season) => ({
        season_number: season.season_number,
        name: season.name,
        episode_count: season.episode_count,
        poster_url: season.poster_path
          ? `${TMDB_IMAGE_BASE}/w500${season.poster_path}`
          : null,
      })),
    });
  } catch (error) {
    return sendError(res, error, "TV details error");
  }
});

// TV SEASON EPISODES
app.get("/api/catalog/tv/:id/season/:season", async (req, res) => {
  try {
    const id = String(req.params.id);
    const season = String(req.params.season);

    if (
      !isValidPositiveNumber(id) ||
      !/^\d+$/.test(season)
    ) {
      return res.status(400).json({
        success: false,
        error: "Valid TV ID and season number required.",
      });
    }

    const data = await tmdbRequest(
      `/tv/${id}/season/${season}`,
      { language: "en-US" }
    );

    return res.json({
      success: true,
      tmdb_id: Number(id),
      season_number: data.season_number,
      name: data.name,
      episodes: (data.episodes || []).map((episode) => ({
        episode_id: episode.id,
        episode_number: episode.episode_number,
        season_number: episode.season_number,
        name: episode.name,
        overview: episode.overview || "",
        still_url: episode.still_path
          ? `${TMDB_IMAGE_BASE}/w500${episode.still_path}`
          : null,
        air_date: episode.air_date || null,
        rating: episode.vote_average ?? null,
        vidy_path:
          `/tv/${id}/${episode.season_number}/${episode.episode_number}`,
      })),
    });
  } catch (error) {
    return sendError(res, error, "TV season error");
  }
});

// ==================================================
// VIDY PLAYBACK API
// ==================================================

// Generate Vidy player URL.
// This does not proxy video data through Render.

function buildVidyUrl(path) {
  const url = new URL(path, VIDY_BASE_URL);

  url.searchParams.set("color", VIDY_PLAYER_COLOR);
  url.searchParams.set("autoplay", "false");

  return url.toString();
}

// MOVIE PLAYER URL
app.get("/api/playback/movie/:id", (req, res) => {
  const id = String(req.params.id);

  if (!isValidPositiveNumber(id)) {
    return res.status(400).json({
      success: false,
      error: "A valid TMDB movie ID is required.",
    });
  }

  const playerUrl = buildVidyUrl(`/movie/${id}`);

  return res.json({
    success: true,
    provider: "vidy",
    media_type: "movie",
    tmdb_id: Number(id),
    player_url: playerUrl,
    embed_url: playerUrl,
  });
});

// TV EPISODE PLAYER URL
app.get(
  "/api/playback/tv/:id/:season/:episode",
  (req, res) => {
    const id = String(req.params.id);
    const season = String(req.params.season);
    const episode = String(req.params.episode);

    if (
      !isValidPositiveNumber(id) ||
      !/^\d+$/.test(season) ||
      !isValidPositiveNumber(episode)
    ) {
      return res.status(400).json({
        success: false,
        error: "Valid TMDB ID, season and episode are required.",
      });
    }

    const playerUrl = buildVidyUrl(
      `/tv/${id}/${season}/${episode}`
    );

    return res.json({
      success: true,
      provider: "vidy",
      media_type: "tv",
      tmdb_id: Number(id),
      season: Number(season),
      episode: Number(episode),
      player_url: playerUrl,
      embed_url: playerUrl,
    });
  }
);

// PLAYBACK ROUTE STATUS
app.get("/api/playback/status", (req, res) => {
  return res.json({
    success: true,
    provider: "vidy",
    configured: true,
    movie_endpoint: "/api/playback/movie/:id",
    tv_endpoint: "/api/playback/tv/:id/:season/:episode",
    note: "URL generation is configured. Actual video availability must be tested separately.",
  });
});

// ==================================================
// LIVE TV API
// ==================================================

app.use("/api/live-tv", require("./live_tv"));

// ==================================================
// START SERVER
// ==================================================

app.listen(PORT, "0.0.0.0", () => {
  console.log(`KENT STREAM API running on port ${PORT}`);
  console.log("Payment gateway: Paystack");
  console.log("Supabase: configured when environment variables are set");
  console.log("TMDB catalogue: enabled when token is configured");
  console.log("Vidy playback URL routes: enabled");
  console.log("Live TV API: connected");
});
