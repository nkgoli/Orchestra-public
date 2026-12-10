/** P10MUSE-01: offline installed Muse acceptance through the packaged Orchestra ACP host. */
import assert from "node:assert/strict";
import {createHash,randomUUID} from "node:crypto";
import {createReadStream} from "node:fs";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {isAbsolute,join,resolve} from "node:path";
import {ManagedAcpRuntimeHostSupervisor,StdioAcpRuntimeHostClient,discoverCodingAgentRuntimes} from "../../../service/dist/infrastructure/runtime/index.js";

const executable = process.env.ORCHESTRA_MUSE_CODE_BIN;
const catalogOnly = process.argv.includes("--catalog");
if (!executable || !isAbsolute(executable)) throw new Error("Supply the exact installed ORCHESTRA_MUSE_CODE_BIN; no updater or PATH lookup is used.");
if(catalogOnly && !isAbsolute(process.env.ORCHESTRA_MUSE_CONFIG_HOME ?? "")) throw new Error("Catalog observation needs the native-observed ORCHESTRA_MUSE_CONFIG_HOME.");
const repository = resolve(import.meta.dirname,"../../..");
const runtimeRoot = join(repository,"app/src-tauri/resources/agent-runtime");
const root = await mkdtemp(join(tmpdir(),"orchestra-installed-muse-"));
const digest = createHash("sha256");
for await (const chunk of createReadStream(executable)) digest.update(chunk);
const fingerprint = `sha256:${digest.digest("hex")}`;
const environment = {...process.env,ORCHESTRA_MUSE_CODE_BIN:executable,ORCHESTRA_MUSE_CODE_SHA256:fingerprint,
  ORCHESTRA_MUSE_CONFIG_HOME:catalogOnly ? process.env.ORCHESTRA_MUSE_CONFIG_HOME : join(root,"config")};
let lease;
let steeringObserved = false;
try {
  const [observed] = await discoverCodingAgentRuntimes({platform:process.platform,arch:process.arch,nodeExecutable:process.execPath,env:environment},["muse-code-cli"]);
  assert.equal(observed?.authenticationState,"authenticated");
  const options = {dataRoot:join(root,"attempt"),conversationDataRoot:join(root,"conversation"),runtimeRoot,nodeExecutable:process.execPath,
    agent:"muse",cwd:join(root,"workspace"),workspaceAccess:"readOnly",parentEnvironment:environment,
    externalAcpCli:{executable,version:observed.version,arguments:[]},
    createClient(admitted) {
      if(catalogOnly) return new StdioAcpRuntimeHostClient(admitted);
      // Test-only overrides choose Muse's offline echo provider in a hermetic account directory.
      return new StdioAcpRuntimeHostClient({...admitted,environment:{...admitted.environment,META_API_KEY:`offline-${randomUUID()}`,
        MUSE_SERVE_ARGS:"--provider echo --disable-write --disable-shell"}});
    }};
  const sessionKey = "muse-installed-offline";
  if(catalogOnly) {
    lease = await new ManagedAcpRuntimeHostSupervisor(options).start();
    const catalog = await hostRequest("models.list",{});
    assert.ok(catalog.models.length>0);
    console.log(JSON.stringify({status:"passed",provider:"muse",version:observed.version,promptFreeModelDiscovery:true,
      discoveredModels:catalog.models.length,modelsWithAnnouncedControls:catalog.models.filter(model=>model.controls !== undefined).length,paidCalls:0}));
  } else {
  for(const index of [1,2]) {
    lease = await new ManagedAcpRuntimeHostSupervisor(options).start();
    const events = lease.client.events()[Symbol.asyncIterator]();
    const session = await hostRequest("session.start",{sessionKey,cwd:options.cwd,...(index===2?{requireExisting:true}:{})});
    if(index===1) assert.equal(session.features?.nativeSteering,true);
    steeringObserved ||= session.features?.nativeSteering === true;
    const requestId = `offline-${index}`, text = `Orchestra Muse offline echo ${index}`;
    await hostRequest("turn.start",{sessionKey,requestId,text,mode:"prompt",timeoutMs:30000});
    let rendered = "";
    for(;;) {
      const next = await bounded(events.next());
      assert.equal(next.done,false);
      assert.equal(next.value.kind,"event");
      const observation = next.value.payload;
      if(observation.requestId !== requestId) continue;
      assert.notEqual(observation.kind,"turn.failure");
      if(observation.event?.type === "text_delta") rendered += observation.event.text;
      if(observation.kind === "turn.result") {assert.equal(observation.result.status,"completed");break;}
    }
    assert.ok(rendered.includes(text));
    // A loaded record can precede its live client; once the resumed turn ran, negotiation is observable again.
    const owned = await hostRequest("session.start",{sessionKey,cwd:options.cwd,requireExisting:true});
    assert.equal(owned.features?.nativeSteering,true);
    const idle = await hostRequest("turn.steer",{sessionKey,requestId:`idle-${index}`,text:"Do not start a detached turn",mode:"steer"});
    assert.equal(idle.status,"promptRequired");
    await lease.close(); lease=undefined;
  }
  console.log(JSON.stringify({status:"passed",provider:"muse",version:observed.version,
    transport:"managed ACP/MSP",offlineEchoTurns:2,persistentResume:true,nativeSteeringNegotiated:steeringObserved,paidCalls:0}));
  }
} finally {
  await lease?.close();
  // Verify the exact temporary target before recursive cleanup.
  const target = resolve(root), temporaryRoot = resolve(tmpdir());
  if(resolve(target,"..") !== temporaryRoot || !target.includes("orchestra-installed-muse-")) throw new Error("Unexpected acceptance cleanup target");
  await rm(target,{recursive:true,force:true});
}
async function bounded(promise) {
  let timer;
  try {return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error("MUSE_ACCEPTANCE_TIMEOUT")),45000);})]);}
  finally {clearTimeout(timer);}
}
async function hostRequest(method,params) {
  try {return await bounded(lease.client.request(method,params));}
  catch(error) {throw new Error(`${method}: ${error.reasonCode ?? "MUSE_ACCEPTANCE_FAILED"}`,{cause:error});}
}
