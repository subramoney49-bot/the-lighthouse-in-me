import type { Config } from "@netlify/functions"
import { getStore } from "@netlify/blobs"
import {
  orders, issueReaderLicence, sendEbookLicenceEmail, sendEmail, SALES_EMAIL, escapeHtml, notifyWhatsApp, type Order,
} from "../shared/shop.mts"

// Every 10 minutes: any paid ebook order still waiting for its reader licence
// (because the reader could not be reached at payment time) gets another try.
// When it works, the buyer gets their code and Reshma gets a "sent" email.
// If it is still failing an hour after payment, Reshma gets one "please step in" email.
// One-off resends Reshma asked for on 2 Dec 2026 (each order handled once).
// Licences created before the move to Netlify storage (2 Dec 07:00 UTC) live in Supabase
// and can't be used right now, so those buyers get a fresh licence.
const RESEND_EMAILS = ["govender.yogi@yahoo.com", "pranithanaidoo691@gmail.com"]
const MOVED_AT = Date.parse("2026-12-02T07:00:00Z")

async function oneOffResends(all: Order[]) {
  const done = getStore({ name: "shop-resend", consistency: "strong" })
  const store = orders()
  for (const order of all) {
    if (!order || order.status !== "paid" || order.product !== "ebook") continue
    if (!RESEND_EMAILS.includes(String(order.email).trim().toLowerCase())) continue
    if (await done.get(order.id)) continue
    const who = `${order.firstName} ${order.lastName}`
    const usable = !!order.ebookCode && Date.parse(order.licenceSentLate ?? order.paidAt ?? "") >= MOVED_AT
    let action = "resent existing code"
    if (!usable) {
      const lic = await issueReaderLicence(who, order.cell)
      if (!lic) { console.error("Resend: could not create licence for", order.email); continue }
      order.ebookCode = lic.code
      order.licencePhone = lic.phone
      order.needsManualCode = false
      order.licenceSentLate = new Date().toISOString()
      action = "issued a new code"
    }
    order.emailSent = await sendEbookLicenceEmail(order)
    await store.setJSON(order.id, order)
    await done.setJSON(order.id, { at: new Date().toISOString(), action, emailSent: order.emailSent })
    console.error(`RESEND ${order.email}: ${action}, email ${order.emailSent ? "sent" : "FAILED"}, phone ${order.licencePhone || "buyer links own"}, paid ${order.paidAt}`)
    await sendEmail(
      SALES_EMAIL(),
      `Licence ${order.emailSent ? "resent" : "NOT sent"}: ${who} (ebook)`,
      `<p>As requested, ${escapeHtml(who)}'s licence was ${action === "resent existing code" ? "emailed again" : "replaced with a new code and emailed"}.</p>
       <p>Email ${order.emailSent ? "sent" : "NOT sent - please send the code yourself"} to ${escapeHtml(order.email)}<br>
       Licence code: ${escapeHtml(order.ebookCode ?? "")}<br>Cell: ${escapeHtml(order.licencePhone || order.cell || "buyer links their own number")}<br>Paid: ${escapeHtml(order.paidAt ?? "")}</p>`,
    )
  }
}

export default async () => {
  const store = orders()
  const { blobs } = await store.list()
  try {
    const all = (await Promise.all(blobs.map((b) => store.get(b.key, { type: "json" })))) as Order[]
    await oneOffResends(all.filter(Boolean))
  } catch (e) { console.error("Resend step failed", e) }
  for (const b of blobs) {
    const order = (await store.get(b.key, { type: "json" })) as Order | null
    if (!order || order.status !== "paid" || order.product !== "ebook" || !order.needsManualCode || order.ebookCode) continue
    // Only recent orders (older ones were before automatic licences and are handled by hand)
    if (Date.now() - Date.parse(order.paidAt ?? order.createdAt) > 3 * 24 * 60 * 60 * 1000) continue

    const who = `${order.firstName} ${order.lastName}`
    const lic = await issueReaderLicence(who, order.cell)
    if (lic) {
      order.ebookCode = lic.code
      order.licencePhone = lic.phone
      order.needsManualCode = false
      order.licenceSentLate = new Date().toISOString()
      order.emailSent = await sendEbookLicenceEmail(order)
      await store.setJSON(order.id, order)
      await sendEmail(
        SALES_EMAIL(),
        `Licence sent: ${who} (ebook)`,
        `<p>The reader is reachable again and ${escapeHtml(who)}'s licence code has been created.</p>
         <p>Buyer email ${order.emailSent ? "sent" : "NOT sent - please send the code yourself"}.<br>
         Name: ${escapeHtml(who)}<br>Email: ${escapeHtml(order.email)}<br>Cell: ${escapeHtml(order.cell || "-")}<br>
         Licence code: ${escapeHtml(lic.code)}<br>Paid: ${escapeHtml(order.paidAt ?? "")}</p>
         <p>Nothing more for you to do.</p>`,
      )
      console.log("Late licence sent for order", order.id)
      continue
    }

    const paidMs = Date.parse(order.paidAt ?? order.createdAt)
    if (!order.retryAlertSent && Date.now() - paidMs > 60 * 60 * 1000) {
      order.retryAlertSent = true
      await store.setJSON(order.id, order)
      await sendEmail(
        SALES_EMAIL(),
        `ACTION NEEDED - licence still not created for ${who}`,
        `<p>The website has been trying for over an hour, but the reader still can't create a licence for this ebook buyer.</p>
         <p>Name: ${escapeHtml(who)}<br>Email: ${escapeHtml(order.email)}<br>Cell: ${escapeHtml(order.cell || "-")}<br>
         Paid: ${escapeHtml(order.paidAt ?? "")}</p>
         <p>Please create a licence on Reader Admin and paste it next to this order on the website admin page (it emails the buyer for you).
         The website will keep trying in the meantime.</p>`,
      )
      await notifyWhatsApp(`ACTION NEEDED: ebook licence still not created for ${who} (${order.cell || order.email}).`)
    }
  }
}

export const config: Config = { schedule: "*/10 * * * *" }
