import { mkdir, readFile, writeFile, rename, rmdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { verifyIdentity } from './protection.mjs';

// Fail on concurrent access. Never silently overwrite a trusted root or accept
// a registry rollback. Keys must be confirmed through an independent channel.
export function createTrustStore(path) {
  async function update(action) {
    await mkdir(dirname(path),{recursive:true,mode:0o700});
    await mkdir(path+'.lock',{mode:0o700});
    try {
      let data={};try{data=JSON.parse(await readFile(path,'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;}
      const result=action(data);
      await writeFile(path+'.tmp',JSON.stringify(data,null,2),{mode:0o600});await rename(path+'.tmp',path);return result;
    } finally {await rmdir(path+'.lock');}
  }
  return {
    async pin(serviceId,rootFingerprint) {
      if(!/^[a-f0-9]{64}$/.test(rootFingerprint)) throw new Error('A confirmed provider fingerprint is required.');
      return update(data=>{if(Object.hasOwn(data,serviceId))throw new Error('Service already pinned. Existing trust cannot be silently replaced.');Object.defineProperty(data,serviceId,{value:{root:rootFingerprint,version:0,revoked:false},enumerable:true,writable:true});});
    },
    async check(record) {
      return update(data=>{
        const pin=data[record?.serviceId];if(!Object.hasOwn(data,record?.serviceId)||!pin)throw new Error('Pin this provider through an independent channel first.');
        if(pin.revoked || record.revoked){pin.revoked=true;return {revoked:true};}
        const fingerprint=verifyIdentity(record,pin.root);
        if(record.version<pin.version)throw new Error('Provider identity rollback rejected.');
        pin.version=record.version;return {providerRoot:pin.root,providerFingerprint:fingerprint};
      }).then(result=>{if(result.revoked)throw new Error('Provider identity is revoked.');return result;});
    },
  };
}
