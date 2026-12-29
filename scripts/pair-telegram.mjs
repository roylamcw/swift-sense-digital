// Only the first 30 minutes of an operator request permit registration.
// Later builds can inspect delivery for 24 hours. Storage readiness is
// independent of the pairing window. Previews never access live services.
if (process.env.VERCEL_ENV === "production" && process.env.TELEGRAM_PAIR_REQUEST) {
  const { pairTelegram } = await import("../app/api/telegram/pairing.ts");
  const state = await pairTelegram(process.env, fetch, Math.floor(Date.now() / 1000), {
    checkDelivery: true,
  });
  if (state !== "inactive") console.info("[telegram-pair]", state);
  const { checkCrewStorage } = await import("../app/api/telegram/crew-store.ts");
  console.info("[crew-storage]", await checkCrewStorage(process.env));
}
