// Runs after a successful build. Only a time-limited, operator-created
// TELEGRAM_PAIR_REQUEST in Production permits registration. All other builds
// are offline. A Telegram outage must not interrupt the main website.
if (process.env.VERCEL_ENV === "production" && process.env.TELEGRAM_PAIR_REQUEST) {
  const { pairTelegram } = await import("../app/api/telegram/pairing.ts");
  const state = await pairTelegram(process.env);
  if (state !== "inactive") console.info("[telegram-pair]", state);
}
