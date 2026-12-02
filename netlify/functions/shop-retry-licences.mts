import type { Config } from "@netlify/functions"
import {
  orders, issueReaderLicence, sendEbookLicenceEmail, sendEmail, SALES_EMAIL, escapeHtml, notifyWhatsApp, type Order,
} from "../shared/shop.mts"

// Every 10 minutes: any paid ebook order still waiting for its reader licence
// (because the reader could not be reached at payment time) gets another try.
// When it works, the buyer gets their code and Reshma gets a "sent" email.
// If it is still failing an hour after payment, Reshma gets one "please step in" email.
export default async () => {
  const store = orders()
  const { blobs } = await store.list()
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
