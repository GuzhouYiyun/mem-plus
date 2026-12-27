// bun qa/probes/probe-hosted-variant.mts [isolated package]
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const root = mkdtempSync(path.join(tmpdir(), 'mem-plus-variant-'));
process.env.XDG_CONFIG_HOME = root;
delete process.env.OPENCODE_CONFIG_DIR;
const load = (file: string) => import(pathToFileURL(path.resolve(process.argv[2] ?? '.', 'plugin/src', file)).href);
try {
  const { readModelConfig } = await load('model/config.ts');
  const { handleModelList, saveSettings } = await load('web/api.ts');
  const { readPluginConfig } = await load('web/config-file.ts');
  const { hostedComplete } = await load('capture-deps.ts');
  const { registerMemoryVariant } = await load('llm.ts');
  const model = { providerID: 'fixture', modelID: 'org/test', package: '@ai-sdk/openai',
    variants: [{ id: 'low' }, { id: 'high', settings: { reasoningEffort: 'medium' }, headers: { mock: 'private' } }] };
  const alias = { ...model, id: 'catalog', name: '目录别名', variants: [
    {id: 'fast', settings: {reasoningEffort:'low', extra:'private'}},
    {id: 'mem-plus-high'}, {id:'invalid#alias'}, {id:'low',body:{arbitrary:'private'}},
  ] };
  const response = await (await handleModelList(async () => ({data: [model, alias], default: alias}))).json();
  assert.equal(response.data.default, 'fixture/catalog');
  assert.deepEqual(response.data.models.find(item => item.value === 'fixture/catalog')?.efforts, {fast:'low'});
  const original = response.data.models.find(item => item.value === 'fixture/org/test');
  assert.deepEqual(original.variants, ['low','high']);
  assert.deepEqual(original.efforts, {low:'low',high:'medium'});
  assert.ok(!JSON.stringify(response).includes('private'));
  const dir = path.join(root,'opencode','mem-plus');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'config.jsonc');
  writeFileSync(file, '{ // keep\n "model": {"hostedModel":"fixture/org/test"}, "other": 12 }');
  const seen: unknown[] = [];
  const ctx = { model: { list: async () => ({data:[model]}), transform: async (fn: Function) => {
    fn({ get: () => model, update: (_p: string,_m: string, edit: Function) => edit(model) });
    return {dispose: async () => {}};
  } }, generate: { text: async ({model}: any) => {seen.push(model);return {text:'done'};} } };
  for (const variant of ['low','high','']) {
    const hostedModel = `fixture/org/test${variant ? '#'+variant : ''}`;
    const saved = await saveSettings({ options: { model: { hostedModel } }, sha256: readPluginConfig().sha256, log() {} });
    assert.equal(saved.status, 200);
    const ref = readModelConfig(readPluginConfig().options).hostedModel;
    assert.equal(ref.id, 'org/test');
    assert.equal(ref.variant, variant || undefined);
    const registration = await registerMemoryVariant(ctx, ref);
    await hostedComplete(ctx, registration.model)({prompt:'probe'});
    const expected = variant === 'low' ? 'mem-plus-low' : variant;
    assert.deepEqual(seen.at(-1), {providerID:'fixture', id:'org/test', ...(expected ? {variant:expected} : {})});
    if (variant) assert.equal(model.variants.find(v => v.id===expected)?.settings?.reasoningEffort, variant==='low'?'low':'medium');
    await registration.dispose();
  }
  assert.deepEqual(model.variants[0], {id:'low'});
  assert.deepEqual(readModelConfig({model:{hostedModel:{providerID:'fixture',modelID:'org/test',variant:'low'}}}).hostedModel,
    {providerID:'fixture',id:'org/test',variant:'low'});
  for (const bad of ['fix#bad/org','fixture/org#','fixture/org#bad#low','fixture/#low']) {
    assert.equal(readModelConfig({model:{hostedModel:bad}}).hostedModel,undefined,bad);
  }
  for (const variant of ['medium','high','xhigh','max']) {
    const bare = {id:variant};
    model.variants = [bare];
    const selection = await registerMemoryVariant(ctx, {providerID:'fixture',id:'org/test',variant});
    assert.equal(selection.model.variant, `mem-plus-${variant}`);
    assert.equal(model.variants.at(-1)?.settings?.reasoningEffort, variant);
    assert.deepEqual(bare, {id:variant});
    await selection.dispose();
  }
  const unknown = await registerMemoryVariant(ctx, {providerID:'fixture',id:'org/test',variant:'low'});
  assert.equal(unknown.model.variant,'low');
  assert.ok(!model.variants.some(item=>item.id==='mem-plus-low'));
  await unknown.dispose();
  assert.match(readFileSync(file,'utf8'), /\/\/ keep/);
  assert.equal(readPluginConfig().options.other,12);
  console.log('PASS variant catalog, JSONC save/reset, OpenAI empty variant, provider override, host generation');
} finally { rmSync(root,{force:true,recursive:true}); }
