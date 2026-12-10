import assert from "node:assert/strict";
import { test } from "node:test";
import { ACP_ADAPTER_PROFILES, ACP_ADAPTER_CONTRACTS } from "../../integrations/acp/runtime-host/acp-adapter-profiles.js";
import { musePromptUsage } from "../../integrations/acp/runtime-host/adapter-usage.js";
import { readAdvertisedModels } from "../../integrations/acp/runtime-host/advertised-models.js";
import { applyAndVerifySessionPreferences } from "../../integrations/acp/runtime-host/session-preferences.js";

test("Muse prompt-free discovery and preference restoration use only its advertised controls", async () => {
  const calls = [];
  const model = "muse-fixture";
  const effort = { id: "reasoning_effort", currentValue: "high", options: [{value:"low"},{value:"high"}] };
  const status = {models:{currentModelId:model,availableModelIds:[model,"other-model"]},details:{configOptions:[
    {id:"model",currentValue:model,options:[{value:model,name:"Muse fixture"},{value:"other-model",name:"Other model"}]},effort,
    {id:"mode",currentValue:"default",options:[{value:"default"},{value:"readOnly"},{value:"plan"}]},
  ]}};
  const runtime = {
    async ensureSession(options) { calls.push(["ensure",options]); return "fixture"; },
    async getStatus() { return status; },
    async setConfigOption({key,value}) {
      calls.push([key,value]);
      if(key === "model") {
        status.models.currentModelId=value;
        status.details.configOptions[0].currentValue=value;
        effort.options=value === model ? [{value:"low"},{value:"high"}] : [{value:"high"}];
      }
      if(key === "reasoning_effort") effort.currentValue=value;
    },
    async close(options) { calls.push(["close",options]); },
  };
  assert.deepEqual(await readAdvertisedModels(runtime,"muse","."),{models:[
    {id:model,label:"Muse fixture",controls:{reasoningEfforts:["low","high"]}},
    {id:"other-model",label:"Other model",controls:{reasoningEfforts:["high"]}},
  ]});
  assert.equal(calls[0][1].mode,"oneshot");
  assert.equal(calls.find(([operation]) => operation === "close")[1].discardPersistentState,true);
  const restoredFrom=calls.length;
  await applyAndVerifySessionPreferences(runtime,"fixture",{model,effort:"low",speed:"standard"});
  assert.deepEqual(calls.slice(restoredFrom),[["model",model],["reasoning_effort","low"]]);
});

test("Muse usage separates inclusive input into exclusive cache buckets", () => {
  // Upstream usage fixture: counted-once input 1400 + output 800 = total 2200.
  assert.deepEqual(musePromptUsage({usage:{inputTokens:1400,outputTokens:800,cachedReadTokens:200,cachedWriteTokens:30}}),
    {inputTokens:1170,outputTokens:800,cachedReadTokens:200,cachedWriteTokens:30});
  assert.equal(musePromptUsage({}),undefined);
  assert.deepEqual(musePromptUsage({usage:{inputTokens:10,cachedReadTokens:30}}),{inputTokens:0,cachedReadTokens:30});
  assert.deepEqual(musePromptUsage({usage:{outputTokens:9,inputTokens:NaN,cachedWriteTokens:-1}}),{outputTokens:9});
});

test("Muse counts a prompt once and preserves context without charging historical cumulative totals", () => {
  assert.deepEqual(ACP_ADAPTER_CONTRACTS.muse,{mcpScope:"adapterDefined",usageSource:"sessionCumulative",shim:"muse"});
  const shim = ACP_ADAPTER_PROFILES.muse.stream();
  const request = JSON.stringify({jsonrpc:"2.0",id:1,method:"session/prompt",params:{sessionId:"muse-test",prompt:[]}});
  assert.equal(shim.toAdapter(request),request);
  const update = JSON.stringify({jsonrpc:"2.0",method:"session/update",params:{sessionId:"muse-test",update:{sessionUpdate:"usage_update",used:600,size:9000,_meta:{museCumulative:{inputTokens:99999},usage:{inputTokens:99999}}}}});
  const context = JSON.parse(shim.fromAdapter(update)[0]);
  assert.equal(context.params.update._meta.usage,undefined);
  assert.equal(context.params.update.used,600);
  const response = JSON.stringify({jsonrpc:"2.0",id:1,result:{stopReason:"end_turn",usage:{inputTokens:500,outputTokens:20,cachedReadTokens:400,cachedWriteTokens:10}}});
  const result = shim.fromAdapter(response);
  assert.equal(result.length,2);
  assert.deepEqual(JSON.parse(result[0]).params.update._meta.usage,{inputTokens:90,outputTokens:20,cachedReadTokens:400,cachedWriteTokens:10});
  assert.equal(JSON.parse(result[0]).params.update.size,9000);
  assert.equal(result[1],response);
  assert.deepEqual(shim.fromAdapter(response),[response]);
});
