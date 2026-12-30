import pathlib,json,sqlite3,hashlib
p=pathlib.Path(__import__("sys").argv[1])
db=sqlite3.connect(p/'profiles/local-default/profile-state.db')
try:
 s=json.loads(db.execute("select payload from profile_state_documents where domain='settings'").fetchone()[0])
 s['codexShareHistoryAcrossAccounts']=('on' in __import__('sys').argv)
 v=json.dumps(s,separators=(',',':'),ensure_ascii=('on' in __import__('sys').argv))
 db.execute("update profile_state_documents set payload=?,content_hash=? where domain='settings'",(v,hashlib.sha256(v.encode()).hexdigest()))
 db.commit()
finally:db.close()
for f in ['settings.json','orca-data.json']:
 path=p/f
 if path.exists():
  s=json.loads(path.read_text())
  (s if f=='settings.json' else s['settings'])['codexShareHistoryAcrossAccounts']=('on' in __import__('sys').argv)
  path.write_text(json.dumps(s))
