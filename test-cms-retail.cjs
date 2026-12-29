/* Local regression. Build BE first and run both storefront dev servers.
   Set PLAYWRIGHT_CORE to an installed playwright-core module path.
   Never write to the normal storefront database. */
const fs = require("node:fs"), path = require("node:path"), os = require("node:os");
const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");
const {execFileSync} = require("node:child_process");
const {PrismaClient} = require("@prisma/client");
const {Module} = require("@nestjs/common");
const {NestFactory} = require("@nestjs/core");
const {PrismaService} = require("./dist/prisma/prisma.service");
const {CatalogController} = require("./dist/modules/catalog.controller");
const {AccessController} = require("./dist/modules/admin/access");
const {scopeShopperCookies} = require("./dist/modules/shopper-auth");
require("dotenv").config();
const retail = "http://localhost:3003", business = "http://localhost:3000";
const api = "http://localhost:4000/api/v1";
const ts = require("typescript"), webpack = require("webpack");
const assertLocal = url => assert(["localhost","127.0.0.1"].includes(new URL(url).hostname));
const fixture = '<!doctype html><meta name="viewport" content="width=device-width"><div id="app"></div>';
async function adminBundle(tmp) {
  // Render the actual CMS component without requiring a live staff login or changing the Next proxy.
  const base = path.resolve("../1PLACEE-BUS-FE");
  for(const file of ["components/admin/CatalogCms.tsx","lib/sellerListing.ts","lib/apiClient.ts"]){
    const code=fs.readFileSync(path.join(base,"src",file),"utf8");
    fs.writeFileSync(path.join(tmp,path.basename(file).split(".")[0]+".js"),ts.transpileModule(code,{
      compilerOptions:{jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2021,module:ts.ModuleKind.CommonJS}
    }).outputText);
  }
  fs.writeFileSync(path.join(tmp,"index.js"),'require("react-dom/client").createRoot(document.getElementById("app")).render(require("react").createElement(require("./CatalogCms").CatalogCms))');
  await new Promise((resolve,reject)=>webpack({
    mode:"production",entry:path.join(tmp,"index.js"),output:{path:tmp,filename:"admin.js"},
    resolve:{alias:{"@/lib":tmp},modules:[path.join(base,"node_modules")]},
    optimization:{minimize:false},plugins:[new webpack.DefinePlugin({"process.env.NEXT_PUBLIC_API_URL":JSON.stringify(api)})]
  },(err,stats)=>err||stats.hasErrors()?reject(err||Error(stats.toString({all:false,errors:true}))):resolve()));
  return fs.readFileSync(path.join(tmp,"admin.js"),"utf8");
}
async function run(){
  const schema="cms_qa_"+randomUUID().replaceAll("-","");
  assertLocal(process.env.DATABASE_URL);
  const url=new URL(process.env.DATABASE_URL);
  url.searchParams.set("schema",schema);
  const root=new PrismaClient();
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"placee-ui-"));
  const pages=[];
  const key=randomUUID(),password=randomUUID();
  Object.assign(process.env,{DATABASE_URL:url.href,LOCAL_CATALOG_PUBLISH:"true",ADMIN_SETUP_KEY:key,ADMIN_ORIGIN:business,NODE_ENV:"test",RAZORPAY_KEY_ID:"",RAZORPAY_KEY_SECRET:""});
  let browser,app,created=false;
  try {
    await root.$executeRawUnsafe('CREATE SCHEMA "' + schema + '"');
    created=true;
    execFileSync(process.execPath,[require.resolve("prisma/build/index.js"),"db","push","--skip-generate"],{stdio:"pipe"});
    class TestModule {}
    Module({controllers:[AccessController,CatalogController],providers:[PrismaService]})(TestModule);
    app=await NestFactory.create(TestModule,{logger:["error"],abortOnError:false});
    require("./dist/modules/catalog-cms").configureCmsUpload(app);
    app.use((req,res,next)=>{if(req.headers.cookie)req.headers.cookie=scopeShopperCookies(req.headers.cookie,req.headers.origin);next()});
    app.setGlobalPrefix("api/v1");
    app.enableCors({origin:[retail,business],credentials:true});
    await app.listen(0,"127.0.0.1");
    const base="http://localhost:"+app.getHttpServer().address().port;
    console.log("API port",new URL(base).port);
    const db=app.get(PrismaService);
    assert.equal((await db.$queryRawUnsafe("select current_schema() as n"))[0].n,schema);
    const products=(await (await fetch(api+"/catalog/b2c")).json()).filter(p=>p.stock>0).slice(0,4);
    assert(products.length>=2,"Start local catalog with two available products");
    const seller=await db.user.create({data:{name:"QA Seller",email:"catalog-demo@1placee.invalid",password:randomUUID()}});
    const account=await db.businessAccount.create({data:{userId:seller.id,companyName:"QA shop",city:"Chennai",gstin:"LOCAL-CATALOG-DEMO",pan:"LOCAL-DEMO"}});
    const pic=fs.readFileSync("../1PLACEE-FE/public/section1/card-iphone.jpg");
    for(const p of products)await db.product.create({data:{id:p.id,slug:p.id,title:p.title,sellerId:account.id,category:p.category,channel:"B2C",stock:5,isApproved:true,b2cPrice:Math.round(p.inclusivePaise/100),listingDetails:{inclusivePaise:p.inclusivePaise,gstBasisPoints:p.gstBasisPoints,description:p.description,images:[{type:"image/jpeg",data:pic.toString("base64")}]}}});
    const bundle=await adminBundle(tmp);
    console.log("Isolated API and CMS component ready");
    const {chromium}=require(process.env.PLAYWRIGHT_CORE || "playwright-core");
    browser=await chromium.launch({channel:"chrome",headless:true});
    const errors=[];
    async function open(origin,width){
      const ctx=await browser.newContext({viewport:{width,height:860},serviceWorkers:"block"});
      const page=await ctx.newPage();
      await page.addInitScript(({api,base})=>{
        const original=window.fetch.bind(window);
        window.fetch=(url,options)=>original(typeof url==="string" && url.startsWith(api+"/") ? url.replace(api,base+"/api/v1"):url,options);
      },{api,base});
      page.setDefaultTimeout(15000);
      page.on("pageerror",e=>errors.push(e.message));
      page.on("requestfailed",r=>{if(r.url().startsWith(base))console.log("request failed",r.method(),new URL(r.url()).pathname,r.failure()?.errorText)});
      page.on("console",e=>{if(e.type()==="error" && e.text().includes("CORS"))console.log(e.text().slice(0,200))});
      await ctx.route("**/*",async route=>{
        const req=route.request(),u=new URL(req.url());
        if(u.origin===base && u.pathname.startsWith("/api/v1/")){
          if(req.method()==="POST" && u.pathname.endsWith("/checkout/local") && req.postDataJSON()?.place){
            const cookies=(await req.allHeaders()).cookie||"";
            if(!cookies.includes(origin===retail?"placee_retail_session=":"placee_shopper_session="))errors.push("missing checkout cookie");
          }
          return route.continue();
        }
        if(u.origin==="http://localhost:4000" && req.method()==="GET" && req.resourceType()==="image")
          return route.continue({url:base+u.pathname+u.search});
        if(u.origin!==origin)return route.abort();
        if(!["GET","HEAD"].includes(req.method()))return route.abort();
        return route.continue();
      });
      page.on("response",r=>{if(r.status()>=400)console.log("HTTP",r.status(),new URL(r.url()).pathname)});
      // Navigate to a real loopback response so Chrome classifies the page as local.
      const name="qa-"+randomUUID()+".html";
      const file=path.resolve(origin===retail?"../1PLACEE-FE/public":"../1PLACEE-BUS-FE/public",name);
      fs.writeFileSync(file,fixture,{flag:"wx"});
      pages.push(file);
      assert.equal((await page.goto(origin+"/"+name)).status(),200);
      return page;
    }
    async function post(page,endpoint,body){
      const result=await page.evaluate(async ({url,body})=>{
        const r=await fetch(url,{method:"POST",credentials:"include",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
        return {ok:r.ok,status:r.status,data:await r.json()};
      },{url:api+endpoint,body});
      assert(result.ok,endpoint+" "+result.status+" "+result.data.message);
      return result.data;
    }
    const admin=await open(business,1440);
    const staff={email:"qa-owner@bnxmail.com",password,name:"QA Admin"};
    await post(admin,"/admin/access",{...staff,action:"setup",key});
    await post(admin,"/admin/access",{...staff,action:"login"});
    await admin.addScriptTag({content:bundle});
    const cms=body=>post(admin,"/catalog/cms/manage",body);
    const choice=admin.getByLabel("Choice 1");
    await choice.selectOption(products[1].id);
    await admin.getByRole("button",{name:"Save retail cards"}).click();
    await admin.getByText("Retail product selections saved.").waitFor();
    assert.deepEqual((await cms({action:"list"})).retailCardIds,[products[1].id]);
    await admin.getByPlaceholder("Campaign headline",{exact:false}).fill("Local campaign");
    await admin.locator('select:has(option[value="product"])').selectOption("product");
    await admin.getByLabel("Link slide to a retail product").selectOption({label:products[1].title});
    const file={name:"phone.jpg",mimeType:"image/jpeg",buffer:pic};
    await admin.locator('input[type=file]').first().setInputFiles(file);
    await admin.locator("form img").first().waitFor();
    await admin.getByRole("button",{name:"Save & Publish Section"}).click();
    await admin.getByText("Campaign slide saved & published.").waitFor();
    await admin.setViewportSize({width:390,height:844});
    await admin.getByRole("button",{name:"Edit",exact:true}).last().click();
    await admin.getByPlaceholder("Campaign headline",{exact:false}).fill("Mobile campaign");
    await admin.getByRole("button",{name:"Update & Publish Section"}).click();
    await admin.getByText("Campaign slide updated & published.").waitFor();
    const slide=(await cms({action:"list"})).sections[0];
    assert.equal(slide.title,"Mobile campaign");
    assert(slide.config.imageUrl);
    console.log("CMS: authenticated save, upload, product choice and mobile edit passed");
    const buyer=await open(retail,1440);
    const email="buyer@example.test";
    await post(buyer,"/catalog/auth/shopper",{action:"register",email,password,name:"QA Buyer"});
    await buyer.goto(retail+"/",{waitUntil:"domcontentloaded"});
    await buyer.getByText("Mobile campaign",{exact:true}).first().waitFor();
    const p=products[1];
    await buyer.locator('a[href="/products/seller-listing-'+p.id+'"]').first().click();
    await buyer.getByText("Buy now",{exact:true}).first().click();
    await buyer.setViewportSize({width:390,height:844});
    for(const [k,v] of Object.entries({name:"QA Buyer",phone:"9000000000",pin:"600001",city:"Chennai",street:"QA Road"}))await buyer.locator('input[name='+k+']').fill(v);
    for(const label of ["Deliver to this address","Continue to payment","Place demo order"])await buyer.getByRole("button",{name:new RegExp(label,"i")}).first().click();
    await buyer.getByText("Thank you for your order").waitFor();
    const order=await db.order.findFirstOrThrow({include:{buyer:true}});
    assert.equal(order.buyer.email,email);
    assert.equal((await db.product.findUnique({where:{id:p.id}})).stock,4);
    assert.equal((await db.product.findUnique({where:{id:products[0].id}})).stock,5);
    const id=order.id;
    await buyer.getByText("View your order").click();
    await buyer.getByText(id,{exact:false}).first().waitFor();
    console.log("Retail: campaign, product, mobile COD checkout, account ownership, SKU stock and history passed");
    const sellerPage=await open(business,1440);
    await post(sellerPage,"/catalog/auth/shopper",{action:"demo_enter",profile:"catalog"});
    const flow=(page,action,opts={})=>post(page,"/catalog/b2c/fulfillment/local",{id,action,...opts});
    const packed=(await flow(sellerPage,"pack"))[0];
    assert.equal(packed.status,"PACKED");
    assert(packed.awb);
    await flow(admin,"collect");
    await flow(admin,"deliver",{collectedPaise:p.inclusivePaise});
    const delivered=(await flow(buyer,"history"))[0];
    assert.equal(delivered.status,"DELIVERED");
    assert.equal(delivered.awb,packed.awb);
    assert.match((await flow(buyer,"invoice")).text,/Sandbox COD collected/);
    await buyer.reload({waitUntil:"domcontentloaded"});
    const article=buyer.locator('article').filter({hasText:id}).last();
    await article.locator("header strong").filter({hasText:"Delivered"}).waitFor();
    await article.getByText("Return or replace this order").click();
    await article.getByLabel("Reason").fill("QA request");
    await article.getByRole("button",{name:"Submit request"}).click();
    await article.getByText(/return .*Requested/i).waitFor();
    for(const action of ["approve","collect","refund"])await post(admin,"/catalog/b2c/returns/local",{id,action});
    assert.equal((await flow(buyer,"history"))[0].afterSales.status,"Refunded (demo)");
    assert.equal((await db.product.findUnique({where:{id:p.id}})).stock,5);
    console.log("Seller pack, shipment, COD, buyer invoice, return, sandbox refund and restock passed");
    const bus=await open(business,1440);
    await post(bus,"/catalog/auth/shopper",{action:"login",email,password});
    assert.deepEqual(await flow(bus,"history"),[]);
    await bus.goto(business+"/checkout?items="+encodeURIComponent(JSON.stringify([{id:p.id,quantity:1}])),{waitUntil:"domcontentloaded"});
    for(const [k,v] of Object.entries({name:"QA Buyer",phone:"9000000000",pin:"600001",city:"Chennai",street:"QA Road"}))await bus.locator('input[name='+k+']').fill(v);
    for(const label of ["Review order","Continue to payment","Place demo order"])await bus.locator("button[type=submit]").filter({hasText:label}).click();
    await bus.getByText("Thank you for your order").waitFor();
    const second=(await flow(bus,"history"))[0];
    assert(second.orderId && second.orderId!==id);
    assert.deepEqual((await flow(buyer,"history")).map(o=>o.orderId),[id]);
    await assert.rejects(flow(buyer,"cancel",{id:second.orderId}),/404/);
    await flow(bus,"cancel",{id:second.orderId});
    assert.equal((await db.product.findUnique({where:{id:p.id}})).stock,5);
    await cms({...slide,action:"upsert_section",endsAt:new Date(Date.now()-60000).toISOString()});
    assert.equal((await (await fetch(base+"/api/v1/catalog/cms?channel=B2C")).json()).sections.length,0);
    const checkout = "/catalog/b2c/checkout/local";
    const body = {items:[{id:p.id,quantity:1}],key:randomUUID(),method:"upi",place:true,
      address:{name:"QA",phone:"9000000000",pin:"600001",city:"Chennai",street:"QA Road"},
      expected:p.inclusivePaise,simulation:"failed"};
    await assert.rejects(post(buyer,checkout,body), /400 Demo payment declined/);
    const stock=async()=> (await db.product.findUniqueOrThrow({where:{id:p.id}})).stock;
    assert.equal(await stock(),5);
    body.simulation="success";
    const [first,retry]=await Promise.all([post(buyer,checkout,body),post(buyer,checkout,body)]);
    assert.equal(first.paymentMode,"SIMULATED_UPI");
    assert.equal(first.orderId,retry.orderId);
    assert.equal(await stock(),4);
    await assert.rejects(post(bus,checkout,body), /409/);
    await flow(buyer,"cancel",{id:first.orderId});
    assert.equal(await stock(),5);
    console.log("Declined UPI, simultaneous retry, receipt isolation and stock restoration passed");
    const watchImage=fs.readFileSync("../1PLACEE-FE/public/banners/watches-poster.png").toString("base64");
    for(const [index,override] of [{},{channel:"BOTH",category:"Watches"},{channel:"B2B"},{stock:0},{isApproved:false},{isSuppressed:true},{category:"Watch Accessories"}].entries()){
      const id="watch-"+index;
      await db.product.create({data:{id,slug:id,title:"QA Watch "+index,sellerId:account.id,
        category:"Fashion > Watches",channel:"B2C",stock:2,isApproved:true,b2cPrice:999,
        listingDetails:{inclusivePaise:99900+index*100,brand:"QA Time",gstBasisPoints:1800,description:"Test watch",images:[{type:"image/png",data:watchImage}]},...override}});
    }
    const catalog=base+"/api/v1/catalog/b2c";
    const matches=await (await fetch(catalog+"/search?category=watches&inStockOnly=true")).json();
    assert.deepEqual(matches.map(x=>x.id).sort(),["watch-0","watch-1"]);
    for(const [sort,expected] of [["price_asc",["watch-0","watch-1","watch-3"]],["price_desc",["watch-3","watch-1","watch-0"]]]){
      const response=await fetch(catalog+"/search?category=Watches&q=qa%20time&sort="+sort);
      assert.equal(response.status,200);
      assert.deepEqual((await response.json()).map(p=>p.id),expected);
    }
    assert.equal((await fetch(catalog+"/watch-0")).status,200);
    for(const width of [1440,390]){
      await buyer.setViewportSize({width,height:844});
      await buyer.goto(retail+"/",{waitUntil:"domcontentloaded"});
      const rail=buyer.getByRole("region",{name:"Watches",exact:true});
      await rail.locator("article").first().waitFor();
      assert.equal(await rail.locator("article").count(),2);
      const card=rail.locator("article").filter({hasText:"QA Watch 0"});
      assert.equal(await card.locator("a").first().getAttribute("href"),"/products/seller-listing-watch-0");
      if(width===1440){
        await card.getByLabel("Add to cart").click();
        await card.getByLabel("Remove from cart").waitFor();
        await card.getByLabel("Add to wishlist").click();
        await card.getByLabel("Remove from wishlist").waitFor();
      }
      await rail.getByText("View All").click();
      await buyer.waitForURL("**/search?category=Watches");
      await buyer.getByLabel("Filter catalog by category").waitFor();
      await buyer.locator("main .grid").first().getByText("QA Watch 0",{exact:true}).waitFor();
      assert.equal(new URL(buyer.url()).searchParams.get("category"),"Watches");
      assert.equal(await buyer.getByLabel("Filter catalog by category").inputValue(),"Watches");
    }
    console.log("Retail Watches visibility, actions and category search passed");
    assert.deepEqual(errors,[]);
    console.log("Business B2C checkout, storefront isolation, cancellation and CMS expiry passed");
  }catch(e){
    if(browser)for(const ctx of browser.contexts())for(const page of ctx.pages())console.log(page.url().split("?")[0],(await page.locator("body").innerText({timeout:1500}).catch(()=>"")).slice(0,210));
    throw e;
  }finally{
    for (const file of pages) fs.unlinkSync(file);
    await browser?.close();
    await app?.close();
    if(created)await root.$executeRawUnsafe('DROP SCHEMA "'+schema+'" CASCADE');
    await root.$disconnect();
    for(const file of fs.readdirSync(tmp))fs.unlinkSync(path.join(tmp,file));
    fs.rmdirSync(tmp);
  }
}
run().catch(e=>{console.error(e.stack?.slice(0,1100));process.exitCode=1});
