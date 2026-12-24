import {test} from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {piDependency} from './pi-root.mjs';

test('Pi checks discover hoisted packages and prefer the nested runtime copy', () => {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rcompact-hoist-'));
 try {
  const root=path.join(dir,'node_modules/@earendil-works/pi-coding-agent');
  const name='@earendil-works/pi-ai';
  fs.mkdirSync(root,{recursive:true});
  for (const prefix of [dir,root]) {
   const dependency=path.join(prefix,'node_modules',name);
   fs.mkdirSync(dependency,{recursive:true});
   fs.writeFileSync(path.join(dependency,'package.json'),'{}');
   assert.equal(piDependency(root,name),dependency);
  }
  assert.throws(()=>piDependency(root,'@rcompact-test/missing'),/Missing/);
 } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
