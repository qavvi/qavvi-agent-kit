import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer, protectedClientFromEnvironment } from '../src/mcp.mjs';

test('partial protected MCP configuration cannot start in ordinary mode', async () => {
  assert.equal(await protectedClientFromEnvironment({}, {}), undefined);
  for (const env of [{ QAVVI_PROTECTION:'required' }, { QAVVI_TRUST_STORE:'/tmp/trust.json' }, { QAVVI_PROTECTION:'optional' }]) {
    await assert.rejects(protectedClientFromEnvironment({}, env), /Incomplete/);
  }
});

test('required MCP mode executes only through the protected client and never falls back', async () => {
  let ordinary=0, protectedCalls=0;
  const quote={id:'example',callable:true,method:'POST',input_schema:{type:'object'}};
  const api={quote:async()=>quote,call:async()=>{ordinary++;},prepare:async()=>{ordinary++;}};
  const protectedClient={prepare:async(serviceId,input)=>({serviceId,input,method:'POST',quote,reviewToken:'token',expiresAt:new Date(Date.now()+60000).toISOString(),protection:{mode:'required'}}),execute:async()=>{protectedCalls++;throw Error('Invalid provider signature');}};
  const server=createServer(api,{protectedClient}), client=new Client({name:'protected-test',version:'1'});
  const[a,b]=InMemoryTransport.createLinkedPair();
  try {
    await server.connect(a);await client.connect(b);
    const prepare=await client.callTool({name:'prepare_service_call',arguments:{serviceId:'example',input:{text:'document'}}});
    const plan=JSON.parse(prepare.content[0].text);assert.equal(plan.protection.mode,'required');
    const denied=await client.callTool({name:'execute_service_call',arguments:{planId:plan.planId,approved:false}});assert.equal(denied.isError,true);assert.equal(protectedCalls,0);
    const failed=await client.callTool({name:'execute_service_call',arguments:{planId:plan.planId,approved:true}});assert.equal(failed.isError,true);assert.equal(protectedCalls,1);assert.equal(ordinary,0);
    const retry=await client.callTool({name:'execute_service_call',arguments:{planId:plan.planId,approved:true}});assert.equal(retry.isError,true);assert.equal(protectedCalls,1);
  } finally {await client.close();await server.close();}
});

test('MCP exposes only the reviewed execution path',async()=>{
 let invoked=0;const server=createServer({call:async()=>{invoked++;}});const client=new Client({name:'test',version:'1'});const[a,b]=InMemoryTransport.createLinkedPair();
 try{await server.connect(a);await client.connect(b);const{tools}=await client.listTools();assert.equal(tools.length,7);assert.equal(tools.some(t=>t.name==='call_service'),false);assert.equal(tools.find(t=>t.name==='execute_service_call').annotations.readOnlyHint,false);const old=await client.callTool({name:'call_service',arguments:{serviceId:'scope',input:{}}});assert.equal(old.isError,true);assert.equal(invoked,0);}
 finally{await client.close();await server.close();}
});

test('MCP reviewed call validates, requires approval, and executes only once', async () => {
  let invoked = 0;
  const quote=()=>({ id:'scope',callable:true,input_schema:{type:'object',properties:{input:{type:'string'}},required:['input'],additionalProperties:false} });
  const server = createServer({
    prepare:async(serviceId,input,method)=>({serviceId,input,method,quote:quote(),reviewToken:'test-review',expiresAt:new Date(Date.now()+300000).toISOString()}),
    quote: async () => ({ id: 'scope', callable: true, input_schema: { type: 'object', properties: { input: { type: 'string' } }, required: ['input'], additionalProperties: false } }),
    call: async () => { invoked++; return { answer: 'research' }; },
  });
  const client = new Client({ name: 'review-test', version: '1.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(a); await client.connect(b);
    const invalid = await client.callTool({ name: 'prepare_service_call', arguments: { serviceId: 'scope', input: {} } });
    assert.equal(invalid.isError, true);
    const prepared = await client.callTool({ name: 'prepare_service_call', arguments: { serviceId: 'scope', input: { input: 'coinbase/x402' } } });
    const { planId } = JSON.parse(prepared.content[0].text);
    assert.equal(invoked, 0);
    const denied = await client.callTool({ name: 'execute_service_call', arguments: { planId, approved: false } });
    assert.equal(denied.isError, true);
    assert.equal(invoked, 0);
    const executed = await client.callTool({ name: 'execute_service_call', arguments: { planId, approved: true } });
    assert.equal(JSON.parse(executed.content[0].text).result.answer, 'research');
    const repeated = await client.callTool({ name: 'execute_service_call', arguments: { planId, approved: true } });
    assert.equal(repeated.isError, true);
    assert.equal(invoked, 1);
  } finally { await client.close(); await server.close(); }
});

test('public swap estimates require an explicit RPC flag and reject private inputs before access', async t => {
  const name = 'quote_devnet_swap';
  const args = {direction: 'WSOL-USDC', amountIn: '100000', slippageBps: 50};
  const allowed = {...args, allowPublicRpc: true};
  const server = createServer({});
  const client = new Client({name: 'swap-test',version: '1'});
  const [a, b] = InMemoryTransport.createLinkedPair();
  const fetcher = t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const { id } = JSON.parse(options.body);
    return Response.json({jsonrpc:'2.0', id, result:'wrong-network'});
  });
  try {
    await server.connect(a);
    await client.connect(b);
    const tool = (await client.listTools()).tools.find(x => x.name === name);
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.openWorldHint, true);
    assert.equal(tool.inputSchema.additionalProperties, false);
    for (const request of [
      args, {...args, allowPublicRpc:false}, {...args, allowPublicRpc:'true'},
      {...allowed, amountIn:1}, {...allowed, amountIn:'1e8'}, {...allowed, amountIn:'1000000001'},
      {...allowed, direction:'USDC-WSOL', amountIn:'1000001'}, {...allowed, direction:'other'},
      {...allowed, slippageBps:1.2}, {...allowed, slippageBps:501},
      {...allowed, pool:'invalid'}, {...allowed, rpc:'https://example.com'},
      {...allowed, sender:'sample-private-input'}, {...allowed, transaction:'sample-private-input'},
    ]) {
      const result = await client.callTool({name, arguments:request});
      assert.equal(result.isError, true);
      assert.doesNotMatch(result.content[0].text, /sample-private-input/);
    }
    assert.equal(fetcher.mock.callCount(), 0);
    const mismatch = await client.callTool({name, arguments:allowed});
    assert.equal(mismatch.isError, true);
    assert.equal(fetcher.mock.callCount(), 1);
    assert.equal(JSON.parse(fetcher.mock.calls[0].arguments[1].body).method, 'getGenesisHash');
    fetcher.mock.mockImplementation(async () => { throw Error('untrusted RPC error'); });
    const failed = await client.callTool({name, arguments:allowed});
    assert.equal(failed.isError, true);
    assert.doesNotMatch(failed.content[0].text, /untrusted RPC/);
    assert.equal(fetcher.mock.callCount(), 2);
  } finally {
    await client.close();
    await server.close();
  }
});
