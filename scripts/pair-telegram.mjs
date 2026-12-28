// Only the first 30 minutes of an operator request permit registration.
// Until the 24-hour test expires, later production builds can only inspect
// delivery status. Previews stay offline and failures never block the site.
if (process.env.VERCEL_ENV === "production" && process.env.TELEGRAM_PAIR_REQUEST) {
  const { pairTelegram } = await import("../app/api/telegram/pairing.ts");
  const state = await pairTelegram(process.env, fetch, Math.floor(Date.now() / 1000), {
    checkDelivery: true,
  });
  if (state !== "inactive") console.info("[telegram-pair]", state);
}
