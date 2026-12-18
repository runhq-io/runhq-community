import { describe, it, expect } from 'vitest';
import { formatFullTopology } from './modifyWorkflow.js';
describe('formatFullTopology', () => {
  it('renders every node id+type and every edge, stable + parseable', () => {
    const def = { nodes:[
      {id:'t1',type:'trigger',data:{kind:'job-started'}},
      {id:'t2',type:'trigger',data:{kind:'cron',schedule:'0 9 * * *'}},
      {id:'g',type:'chat',data:{label:'Generate'}},
      {id:'e',type:'end',data:{}},
    ], edges:[
      {id:'x1',source:'t1',target:'g'},{id:'x2',source:'t2',target:'g'},{id:'x3',source:'g',target:'e'},
    ]} as any;
    const s = formatFullTopology(def);
    for (const id of ['t1','t2','g','e']) expect(s).toContain(id);
    expect(s).toMatch(/t1\s*->\s*g/); expect(s).toMatch(/t2\s*->\s*g/); expect(s).toMatch(/g\s*->\s*e/);
    expect(s).toContain('job-started'); expect(s).toContain('cron');
    // edges now carry their id so the agent can target delete_edge precisely
    expect(s).toMatch(/x1:\s*t1\s*->\s*g/);
    expect(s).toMatch(/x2:\s*t2\s*->\s*g/);
    expect(s).toMatch(/x3:\s*g\s*->\s*e/);
    expect(formatFullTopology(def)).toBe(s); // deterministic
  });

  it('renders each edge as `<edgeId>: <source> -> <target>` and preserves description', () => {
    const def = { nodes:[{id:'a',type:'chat',data:{}},{id:'b',type:'end',data:{}}],
      edges:[{id:'edge_42',source:'a',target:'b',data:{description:'go'}}] } as any;
    const s = formatFullTopology(def);
    expect(s).toMatch(/edge_42:\s*a\s*->\s*b/);
    expect(s).toContain('go'); // description preserved
  });
});
