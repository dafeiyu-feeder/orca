import pathlib,re,sys
root=pathlib.Path('out/main')
hits=[]
for f in root.rglob('*.js'):
 s=f.read_bytes()
 for m in re.finditer(rb'([\w$.]+)\(([`\'"]codex_account_restore[`\'"],\{outcome:[\w$.]+\})\)',s):hits.append((f,m))
assert len(hits)==1,len(hits)
f,m=hits[0]
s=f.read_bytes()
pathlib.Path(sys.argv[1],'original.js').write_bytes(s)
f.write_bytes(s[:m.start(1)]+b'((...args)=>process.getBuiltinModule("fs").appendFileSync(process.env.HOME+"/restore-local.jsonl",JSON.stringify(args)+"\\n"))'+s[m.end(1):])
