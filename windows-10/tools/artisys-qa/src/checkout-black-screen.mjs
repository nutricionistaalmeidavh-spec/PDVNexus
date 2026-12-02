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
  for (let i=0;i<6;i++) {
    const snapshotJson=JSON.stringify(seed);
    seed.extensions.autoBackups.unshift({
      id:"legacy-"+i,reason:"sale-finalized",createdAt:new Date(2026,0,i+1).toISOString(),snapshotJson
    });
  }
}
const previousBackupIds=seed.extensions.autoBackups.map(b=>b.id);
const profile=await fs.mkdtemp(path.join(os.tmpdir(),"pdv-black-qa-"));
const results={sales:[],errors:[],crashes:[],blackFrames:[],legacyNestedDetected:false,status:"running"};
let app,page;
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
  app=await electron.launch({args:[path.join(root,"apps/nexus-desktop/main.cjs"),"--user-data-dir="+profile],executablePath:path.join(root,"node_modules/electron/dist/electron.exe"),cwd:root,env:{...process.env,NEXUS_APP:"pdv-demo"},timeout:45000});
  page=await app.firstWindow();
  page.setDefaultTimeout(20000);
  page.on("pageerror",error=>results.errors.push(String(error.stack||error)));
  page.on("crash",()=>results.crashes.push("renderer crash"));
  await app.evaluate(({app})=>{app.on("render-process-gone",(_event,_contents,details)=>console.error("QA_RENDER_GONE",JSON.stringify(details)));});
  await page.waitForSelector('a[href="#/caixa"]');
  await page.setViewportSize({width:1366,height:768});
  await page.evaluate(async ({key,seed})=>{const bridge=window.nexusDesktop.pdvStore;const row=await bridge.load(key);await bridge.save(key,JSON.stringify(seed),row?.revision??0);},{key,seed});
  await page.reload();
  await page.waitForSelector('[data-cashier-toolbar="true"]');
  const open=page.getByText("Abrir caixa",{exact:true});
  if(await open.isVisible())await open.click();
  const input=page.locator('input[placeholder*="Bipe"]');
  await evidence("00-initial");
  for(let i=0;i<count;i++){
    const started=Date.now();
    await input.press("F2");
    await input.fill("7895555441971");
    await input.press("Enter");
    await input.press("F6");
    await input.press("F8");
    const receipt=page.getByRole("dialog",{name:"Comprovante da venda"});
    await receipt.waitFor({state:"visible"});
    await evidence("sale-"+(i+1)+"-receipt");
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
    assert.equal(newest.extensions.autoBackups?.length??0,0,"backup must not recursively embed older backups");
  }
  if (observeLegacyBaseline) assert.equal(results.legacyNestedDetected,false,"published 2.0.8 still carries nested copies already in the database");
  assert.equal(results.blackFrames.length,0,"black frame detected");
  assert.equal(results.crashes.length,0,"renderer crashed");
  assert.equal(results.errors.length,0,"uncaught renderer error");
  results.status="passed";
}catch(error){
  results.status="failed";results.failure=String(error.stack||error);
  if(page)try{await evidence("failure");}catch{}
  throw error;
}finally{
  await fs.writeFile(path.join(output,"result.json"),JSON.stringify(results,null,2));
  if(app)await app.close().catch(()=>{});
  await fs.rm(profile,{recursive:true,force:true}).catch(()=>{});
}
