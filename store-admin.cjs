// Run with node --env-file=.env store-admin.cjs from the trusted backend console.
const { PrismaClient } = require('@prisma/client')
const { randomUUID, createHash } = require('node:crypto')
const db = new PrismaClient()

async function run([action, id, label, terms, end]) {
  if (action === 'review') {
    const token = randomUUID()
    const digest = createHash('sha256').update(token).digest('hex')
    const count = await db.$executeRaw`
      INSERT INTO "PurchaseReview" ("itemId", digest, expires)
      SELECT i.id, ${digest}, now()+interval '30 days'
      FROM "OrderItem" i JOIN "Order" o ON o.id=i."orderId"
      WHERE i.id=${id} AND o.status='DELIVERED' AND o.channel='B2C'
      ON CONFLICT ("itemId") DO UPDATE SET digest=excluded.digest, expires=excluded.expires
      WHERE "PurchaseReview".submitted IS NULL`
    if (!count) throw Error('Requires an unreviewed delivered B2C order item')
    return token
  }
  if (action === 'disable') {
    return db.$executeRaw`UPDATE "StoreCampaign" SET approved=false WHERE id=${id}`
  }
  if (action === 'list') return db.$queryRaw`SELECT * FROM "StoreCampaign" ORDER BY expires DESC LIMIT 100`
  if (!['ad','bank','delivery'].includes(action) || !label?.trim() || !terms?.trim() ||
      label.length>100 || terms.length>500 || !(Date.parse(end)>Date.now())) {
    throw Error('Use review ITEM_ID | list | disable CAMPAIGN_ID | bank/ad/delivery PRODUCT_ID LABEL TERMS END_ISO. Delivery uses a six-digit PIN and min-max calendar days.')
  }
  if (action === 'delivery') {
    const days=terms.match(/^(\d{1,2})-(\d{1,2})$/)
    if (!/^[1-9]\d{5}$/.test(label) || !days || +days[1]>+days[2]) throw Error('Invalid PIN or day range')
  }
  const key=randomUUID()
  await db.$executeRaw`INSERT INTO "StoreCampaign" (id,"productId",kind,label,terms,expires,approved)
    VALUES (${key},${id},${action},${label},${terms},${new Date(end)},true)`
  return key
}
run(process.argv.slice(2)).then(console.log).catch(error=>{
  console.error(error.message)
  process.exitCode=1
}).finally(()=>db.$disconnect())
