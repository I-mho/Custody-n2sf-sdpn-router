// Optional browser verification. Install Playwright or set PLAYWRIGHT_MODULE.
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const fs=require('node:fs');
const assert=require('node:assert/strict');
(async()=>{
  fs.mkdirSync('runtime',{recursive:true});
  const browser=await chromium.launch({headless:true,channel:'chrome'});
  try{
    const page=await browser.newPage({viewport:{width:1600,height:1100}});
    const errors=[];page.on('pageerror',e=>errors.push(e.message));
    page.on('console',msg=>{if(msg.type()==='error'&&!msg.text().includes('favicon'))errors.push(msg.text());});
    await page.goto((process.env.SDPN_TEST_URL||'http://127.0.0.1:8765')+'/dashboard');
    await page.waitForFunction(()=>document.querySelector('#connection').textContent.includes('LIVE'));
    for(const [scenario,decision] of [['public','ALLOW_EXT'],['sensitive','RESTRICT_INT'],['classified','BLOCK'],['mask','MASK_REQUIRED'],['approval','APPROVAL_REQUIRED'],['budget','RESTRICT_INT'],['latency','HOLD'],['quarantine','QUARANTINE'],['tamper','ALLOW_EXT']]){
      await page.selectOption('#scenario',scenario);await page.click('#runDemo');
      await page.waitForFunction(()=>!document.querySelector('#runDemo').disabled);
      assert.equal(await page.locator('#decision').innerText(),decision,scenario);
    }
    await page.waitForFunction(()=>document.querySelector('#statDestination').textContent==='SUSPENDED');
    await page.click('#requestResume');
    await page.waitForFunction(()=>!document.querySelector('#approveResume').disabled);
    await page.click('#approveResume');
    await page.waitForFunction(()=>document.querySelector('#statDestination').textContent==='ACTIVE');
    await page.selectOption('#scenario','sensitive');await page.click('#runDemo');
    await page.waitForFunction(()=>!document.querySelector('#runDemo').disabled);
    await page.evaluate(()=>scrollTo(0,0));
    await page.screenshot({path:'runtime/dashboard-desktop.png',fullPage:true});
    await page.click('[data-tab="bench"]');await page.click('#runBench');
    await page.waitForSelector('#downloadBench');
    assert.equal(await page.locator('#benchResults tbody tr').count(),3);
    await page.screenshot({path:'runtime/benchmark-desktop.png',fullPage:true});
    await page.click('[data-tab="rq2"]');
    const oldVolume = await page.locator('#tcoVolVal').innerText();
    await page.locator('#tcoVol').press('ArrowRight');
    assert.notEqual(await page.locator('#tcoVolVal').innerText(), oldVolume);
    await page.click('[data-tab="rq3"]');
    assert.ok(await page.locator('#rq3PolicyBody tr').count() >= 4);
    await page.click('[data-tab="live"]');
    await page.selectOption('#customGrade', 'C');
    await page.click('#runCustomDemo');
    await page.waitForFunction(()=>!document.querySelector('#runCustomDemo').disabled);
    assert.equal(await page.locator('#decision').innerText(), 'BLOCK');
    let realInference = 'disabled';
    if (await page.locator('#labMode').isVisible()) {
      await page.click('#labMode');
      await page.waitForFunction(()=>document.querySelector('#connection').textContent.includes('LIVE'));
      await page.selectOption('#scenario','sensitive');
      await page.click('#runDemo');
      await page.waitForFunction(()=>document.querySelector('#timeline').textContent.includes('LAB_INFERENCE_COMPLETED'), null, {timeout:35000});
      assert.match(await page.locator('#timeline').innerText(), /모델 호출 시작/);
      assert.match(await page.locator('#timeline').innerText(), /입력 \d+ \/ 출력 \d+ 토큰/);
      await page.selectOption('#scenario','classified');
      await page.click('#runDemo');
      await page.waitForFunction(()=>document.querySelector('#decision').textContent==='BLOCK');
      await page.waitForFunction(()=>!document.querySelector('#runDemo').disabled);
      assert.doesNotMatch(await page.locator('#timeline').innerText(), /모델 호출 시작/);
      realInference = 'passed';
    }
    await page.setViewportSize({width:390,height:844});
    await page.screenshot({path:'runtime/dashboard-mobile.png',fullPage:true});
    const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth);
    assert.equal(overflow,false,'mobile horizontal overflow');
    assert.deepEqual(errors,[],'browser errors');
    console.log(JSON.stringify({scenarios:9,governance:'passed',benchmark:'passed',real_inference:realInference,mobile_overflow:overflow,browser_errors:errors}));
  }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exit(1)});
