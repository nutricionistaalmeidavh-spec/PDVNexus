import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { _electron as electron } from "playwright";
import { PNG } from "pngjs";

const root = path.resolve(process.argv[2]);
const output = path.resolve(process.argv[3]);
const count = Number(process.env.QA_SALES || 25);
const fullJourney = process.env.QA_FULL_JOURNEY === "1";
const seedLegacyHistory = process.env.QA_LEGACY_EMBEDDED_BACKUPS === "1";
const observeLegacyBaseline = process.env.QA_OBSERVE_LEGACY_BASELINE === "1";
const historicalCount = seedLegacyHistory ? 1500 : 1000;
const key = "nexus-core:pdv-store:v1";
await fs.mkdir(output, { recursive: true });
const seed = JSON.parse(await fs.readFile(path.join(root,"qa/flows/pdv-demo-90s.json"),"utf8")).steps.find(s=>s.action==="desktopStoreSet").value;
seed.catalogProducts.find(p=>p.productCode==="00101").stock=1000;
const historical = seed.completedSales[0];
seed.completedSales = Array.from({length: historicalCount},(_,i)=>({...historical,number:String(100000+i),items:historical.items.map((item,j)=>({...item,id:"QA-"+i+"-"+j}))}));
seed.extensions.receiptPrinterConfig.autoPrint=false;
if (seedLegacyHistory) {
  for (let i=0;i<Number(process.env.QA_LEGACY_BACKUP_DEPTH || 6);i++) {
    const snapshotJson=JSON.stringify(seed);
    seed.extensions.autoBackups.unshift({
      id:"legacy-"+i,reason:"sale-finalized",createdAt:new Date(2026,0,i+1).toISOString(),snapshotJson
    });
  }
}
const previousBackupIds=seed.extensions.autoBackups.map(b=>b.id);
const profile=await fs.mkdtemp(path.join(os.tmpdir(),"pdv-black-qa-"));
const results={stages:[],stageFailures:[],sales:[],errors:[],crashes:[],blackFrames:[],legacyNestedDetected:false,status:"running"};
let app,page;
const runStarted=Date.now();
function stage(name, extra={}) {
  const payload={name,elapsedMs:Date.now()-runStarted,...extra};
  results.stages.push(payload);
  console.log("QA_STAGE",JSON.stringify(payload));
}
async function launch() {
  app=await electron.launch({args:[path.join(root,"apps/nexus-desktop/main.cjs"),"--user-data-dir="+profile],executablePath:path.join(root,"node_modules/electron/dist/electron.exe"),cwd:root,env:{...process.env,NEXUS_APP:"pdv-demo"},timeout:45000});
  page=await app.firstWindow();
  page.setDefaultTimeout(30000);
  page.on("pageerror",error=>results.errors.push(String(error.stack||error)));
  page.on("crash",()=>results.crashes.push("renderer crash"));
  await app.evaluate(({app}, simulatePrinter)=>{
    app.on("render-process-gone",(_event,_contents,details)=>console.error("QA_RENDER_GONE",JSON.stringify(details)));
    if (!simulatePrinter) return;
    globalThis.qaPrintCalls=[];
    app.on("web-contents-created",(_event,contents)=>{
      contents.print=(options,callback)=>{
        const accepted=globalThis.qaPrintCalls.length>0;
        globalThis.qaPrintCalls.push({accepted,silent:options.silent,url:contents.getURL()});
        setImmediate(()=>callback(accepted,accepted?"":"Printer dialog canceled"));
      };
    });
  },fullJourney);
  await page.setViewportSize({width:1366,height:768});
}
async function cashierReady() {
  await page.locator('a[href="#/caixa"]').waitFor({state:"visible",timeout:90000});
  await page.locator('input[placeholder*="Bipe"]').waitFor({state:"visible",timeout:90000});
}
async function stopApp() {
  if (!app) return;
  const current=app; app=null;
  let timer;
  try { await Promise.race([current.close().catch(()=>{}),new Promise(resolve=>{ timer=setTimeout(()=>{current.process().kill();resolve();},15000); })]); }
  finally { clearTimeout(timer); }
}
async function evidence(name) {
  const img=await page.screenshot({path:path.join(output,name+".png"),timeout:15000});
  const decoded=PNG.sync.read(img); let dark=0;
  for(let i=0;i<decoded.data.length;i+=4) if(decoded.data[i]<16&&decoded.data[i+1]<16&&decoded.data[i+2]<16)dark++;
  const ratio=dark/(decoded.width*decoded.height);
  if(ratio>0.98)results.blackFrames.push({name,ratio});
  return ratio;
}
async function snapshot() {
  return page.evaluate(async key=>(await window.nexusDesktop.pdvStore.load(key)).snapshotJson,key);
}
try {
  await launch();
  await cashierReady();
  stage("empty-cashier-ready");
  await page.evaluate(async ({key,seed})=>{const bridge=window.nexusDesktop.pdvStore;const row=await bridge.load(key);await bridge.save(key,JSON.stringify(seed),row?.revision??0);},{key,seed});
  stage("legacy-sqlite-written",{historicalCount,backups:previousBackupIds.length});
  await page.reload({waitUntil:"domcontentloaded",timeout:120000});
  await cashierReady();
  stage("legacy-cashier-ready");
  const open=page.getByText("Abrir caixa",{exact:true});
  if(await open.isVisible())await open.click();
  let input=page.locator('input[placeholder*="Bipe"]');
  await evidence("00-initial");
  for(let i=0;i<count;i++){
    const started=Date.now();
    await input.press("F2");
    await input.fill("7895555441971");
    await input.press("Enter");
    if (fullJourney && i%3===1) await page.getByRole("button",{name:"PIX",exact:true}).click();
    else await input.press("F6");
    await input.press("F8");
    const receipt=page.getByRole("dialog",{name:"Comprovante da venda"});
    await receipt.waitFor({state:"visible"});
    await evidence("sale-"+(i+1)+"-receipt");
    if (fullJourney && i===0) {
      try {
      for (let attempt=1;attempt<=2;attempt++) {
        await receipt.getByRole("button",{name:"Imprimir comprovante",exact:true}).click();
        const deadline=Date.now()+7000;
        let calls=[];
        do {
          calls=await app.evaluate(()=>globalThis.qaPrintCalls.map(({accepted,silent,url})=>({accepted,silent,receiptPage:url.startsWith("data:text/html")})));
          if (calls.length>=attempt) break;
          await page.waitForTimeout(50);
        }while(Date.now()<deadline);
        assert.deepEqual(calls[attempt-1],{accepted:attempt===2,silent:false,receiptPage:true});
      }
      stage("print-cancel-and-retry",{mode:"simulated-native-callback"});
      } catch(error) {
        results.stageFailures.push({stage:"print-cancel-and-retry",error:String(error)});
        console.error("QA_STAGE_FAILURE",JSON.stringify(results.stageFailures.at(-1)));
      }
    }
    await receipt.getByText("Fechar",{exact:true}).click();
    const deadline=Date.now()+20000;
    let state, raw;
    do {
      raw=await snapshot();
      state=JSON.parse(raw);
      if(state.completedSales.length===historicalCount+1+i)break;
      await page.waitForTimeout(100);
    }while(Date.now()<deadline);
    assert.equal(state.completedSales.length,historicalCount+1+i,"sale persisted exactly once");
    assert.equal(state.catalogProducts.find(p=>p.productCode==="00101").stock,999-i,"stock decremented exactly once");
    assert.equal(new Set(state.completedSales.map(s=>s.number)).size,state.completedSales.length,"unique sales");
    if (fullJourney && i%3===1) {
      const latest=state.completedSales.find(s=>s.number===String(100000+historicalCount+i));
      assert.ok(latest?.payments.some(p=>p.method==="PIX"),"PIX persisted under new sale number");
    }
    await evidence("sale-"+(i+1)+"-closed");
    const backups=state.extensions.autoBackups;
    assert.equal(backups.length,Math.min(i+1+previousBackupIds.length,seed.extensions.autoBackupConfig.retention),"backup remains enabled with configured retention");
    if (seedLegacyHistory && i===0) {
      assert.deepEqual(backups.slice(1).map(b=>b.id),previousBackupIds,"retained legacy restore points");
      for (const backup of backups.slice(1)) {
        const restored=JSON.parse(backup.snapshotJson);
        const nestedCount=restored.extensions.autoBackups.length;
        if (nestedCount>0) results.legacyNestedDetected=true;
        if (!observeLegacyBaseline) assert.equal(nestedCount,0,"previous restore point must not embed other backups");
        assert.equal(restored.completedSales.length,historicalCount,"retained historical sales in each legacy restore point");
        assert.equal(restored.catalogProducts.find(p=>p.productCode==="00101").stock,1000,"retained historical stock in each legacy restore point");
      }
    }
    const newest=JSON.parse(backups[0].snapshotJson);
    assert.ok(newest.completedSales.length>=historicalCount,"backup retains the sales history");
    results.sales.push({index:i+1,ms:Date.now()-started,sales:state.completedSales.length,snapshotBytes:Buffer.byteLength(raw),backupBytes:Buffer.byteLength(backups[0].snapshotJson)});
    console.log("QA_SALE",JSON.stringify(results.sales.at(-1)));
    if (fullJourney && i===Math.min(4,count-2)) {
      for (const route of ["#/vendas","#/produtos","#/fechamento","#/caixa"]) {
        await page.locator('a[href="'+route+'"]').click();
        await page.waitForURL(new RegExp(route+"$"));
        await evidence("route-"+route.slice(2));
      }
      stage("history-products-cash-summary-and-return");
      await stopApp();
      await launch();
      await cashierReady();
      const restarted=JSON.parse(await snapshot());
      assert.equal(restarted.completedSales.length,historicalCount+1+i,"sales survived app restart");
      assert.equal(restarted.catalogProducts.find(p=>p.productCode==="00101").stock,999-i,"stock survived app restart");
      assert.ok(restarted.cashSession && !restarted.cashSession.closedAt,"cash session survived app restart");
      await evidence("after-restart");
      input=page.locator('input[placeholder*="Bipe"]');
      stage("restart-with-same-sqlite",{sales:restarted.completedSales.length});
    }
    assert.equal(newest.extensions.autoBackups?.length??0,0,"backup must not recursively embed older backups");
  }
  if (observeLegacyBaseline) assert.equal(results.legacyNestedDetected,false,"published 2.0.8 still carries nested copies already in the database");
  assert.equal(results.blackFrames.length,0,"black frame detected");
  assert.equal(results.crashes.length,0,"renderer crashed");
  assert.deepEqual(results.stageFailures,[],"failed stages");
  assert.equal(results.errors.length,0,"uncaught renderer error");
  results.status="passed";
}catch(error){
  results.status="failed";results.failure=String(error.stack||error);
  if(page)try{await evidence("failure");}catch{}
  throw error;
}finally{
  await fs.writeFile(path.join(output,"result.json"),JSON.stringify(results,null,2));
  await stopApp();
  await fs.rm(profile,{recursive:true,force:true}).catch(()=>{});
}
