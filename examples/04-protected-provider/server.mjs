import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { createProvider, hash } from '../../src/protection.mjs';
import { manifest } from '../../bin/qavvi-identity.mjs';

// Configure from your published service and quote. Keep signing keys outside Git.
const key=JSON.parse(await readFile(process.env.PROVIDER_KEY_FILE,'utf8'));
const service=JSON.parse(await readFile(process.env.SERVICE_FILE,'utf8'));
const quote=JSON.parse(await readFile(process.env.QUOTE_FILE,'utf8'));
const db=new DatabaseSync(process.env.REPLAY_DB || 'provider-replay.sqlite');
db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS requests(service TEXT NOT NULL, id TEXT NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY(service,id));');
const insert=db.prepare('INSERT OR IGNORE INTO requests(service,id,expires) VALUES(?,?,?)');
const run=createProvider({serviceId:service.id,endpoint:service.endpoint,key,manifestDigest:hash(manifest(service)),quoteDigest:hash(quote),gatewayFingerprint:process.env.GATEWAY_FINGERPRINT,paid:Number(service.price)>0,
  claim:async({serviceId,requestId,expiresAt})=>expiresAt>Date.now() && insert.run(serviceId,requestId,expiresAt).changes===1,
  execute:async({text})=>{
    if(typeof text!=='string'||text.length>16000)throw new Error('Expected text under 16000 characters.');
    return {headings:text.split('\n').filter(line=>/^#{1,6} /.test(line)).map(line=>line.replace(/^#+ /,'')),words:text.trim()?text.trim().split(/\s+/).length:0,characters:text.length};
  },
});
const server=createServer(async(req,res)=>{
  if(req.method!=='POST'||req.url!=='/run'){res.writeHead(404).end();return;}
  try{
    let body='';for await(const chunk of req){body+=chunk;if(Buffer.byteLength(body)>32768)throw new Error('Request too large.');}
    const result=await run(JSON.parse(body));res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(result));
  }catch{res.writeHead(400,{'Content-Type':'application/json'}).end(JSON.stringify({error:'Protected request rejected. Check request status before retrying.'}));}
});
server.listen(Number(process.env.PORT || 4205),'127.0.0.1',()=>console.error('QAVVI_PROVIDER_PORT='+server.address().port));
