# Builds promo-v.html (1080x1920 teaser) from promo.html's styles, helpers and sign-in scene.
s = open('promo.html').read()
style = s[s.index('<style>') + 7:s.index('</style>')]
help1 = s[s.index('const $='):s.index('const pending')]
typ = s[s.index('const type='):s.index('const S={')]
s3c = s[s.index('<!-- S3c'):s.index('<!-- S4')]

def r(a, b):
    global s3c
    assert a in s3c, a
    s3c = s3c.replace(a, b)

r('id="w3c" style="left:110px;top:60px;width:1020px;height:780px"', 'id="w3c" style="left:50px;top:330px;width:980px;height:700px"')
r('<div class="view" style="height:690px">', '<div class="view" style="height:610px">')
r('<div class="card abs" style="left:1180px;top:60px;width:630px;height:780px;padding:28px">', '<div class="card abs" style="left:50px;top:1060px;width:980px;height:690px;padding:26px 28px">')
r('id="ph3c" style="left:830px;top:300px"', 'id="ph3c" style="left:770px;top:600px"')
r('<div class="cap" style="font-size:56px"><span class="dot"></span>Passwords and one-time codes. <b>Never shown to the model.</b></div>',
  '<div class="cap" style="font-size:62px;bottom:auto;top:120px">Passwords and one-time codes.<br><b>Never shown to the model.</b></div>')

MARK = 'M60 60V108L18.4 84V36L60 12L101.6 36V84L80 96.5'
vcss = '''
html,body,#stage{width:1080px;height:1920px}
#stage{background:radial-gradient(900px 900px at 15% 6%,rgba(75,75,232,.30),transparent 65%),radial-gradient(800px 800px at 90% 96%,rgba(255,138,110,.10),transparent 60%),var(--bg)}
.bcard{width:680px;padding:44px 48px}.bcard h3{font-size:40px}.bcard p{font-size:27px}.bcard .cb{font-size:34px}
.ev{padding:14px 18px;margin-bottom:12px;font-size:27px}.ev small{font-size:21px}
.site{zoom:1.15}.site .box{top:50px}
'''
body = '''
<div class="scene" id="s1">
 <div class="bcard" id="b1" style="left:70px;top:230px"><div class="cb"><i></i>Verify you are human</div><p style="margin-top:16px">Checking your browser before you continue…</p></div>
 <div class="bcard" id="b2" style="left:330px;top:540px"><div class="x">!</div><h3>Unusual activity detected</h3><p>Automated access is not allowed. Sign in from a recognised device.</p></div>
 <div class="bcard" id="b3" style="left:100px;top:900px"><div class="x">×</div><h3>Access denied</h3><p>Requests from this network are blocked. Error 403.</p></div>
 <div class="cap" id="c1" style="bottom:auto;top:1300px;font-size:92px">Most AI agents get<br><b style="color:var(--a)">stopped at the door.</b></div>
</div>
<div class="scene" id="s2">
 <svg class="abs" style="left:360px;top:500px;width:360px;height:360px" viewBox="0 0 120 120"><path id="mp2" pathLength="1" d="MARK" fill="none" stroke="#8c8cff" stroke-width="10" stroke-linecap="round" stroke-linejoin="round" stroke-dasharray="1" stroke-dashoffset="1"/><circle id="md2" cx="60" cy="60" r="12" fill="#ff8a6e"/></svg>
 <div id="wm2" class="abs sg" style="left:0;right:0;top:900px;text-align:center;font-size:160px">hexactra</div>
 <div class="cap" id="c2" style="bottom:auto;top:1180px;font-size:88px">It walks in <b>as you.</b></div>
</div>
S3C
<div class="scene" id="s9">
 <svg class="abs" style="left:400px;top:540px;width:280px;height:280px" viewBox="0 0 120 120"><path id="mp9" pathLength="1" d="MARK" fill="none" stroke="#8c8cff" stroke-width="10" stroke-linecap="round" stroke-linejoin="round" stroke-dasharray="1" stroke-dashoffset="1"/><circle cx="60" cy="60" r="12" fill="#ff8a6e"/></svg>
 <div id="wm9" class="abs sg" style="left:0;right:0;top:840px;text-align:center;font-size:160px">hexactra</div>
 <div id="tg9" class="abs sg" style="left:0;right:0;top:1090px;text-align:center;font-size:64px;font-weight:500;line-height:1.2">An agent that uses the web<br><b style="color:var(--p);font-weight:700">the way you do.</b></div>
 <div id="ft9" class="abs mut" style="left:0;right:0;top:1310px;text-align:center;font-size:34px;line-height:1.6">Real browser · Your machine<br>Your logins · You in control</div>
</div>
'''.replace('MARK', MARK).replace('S3C', s3c)

script = open('vertical_scenes.js').read()
html = ('<!doctype html><html><head><meta charset="utf-8"><style>' + style + vcss + '</style></head><body><div id="stage">'
        + body + '</div><script>\n' + help1 + 'const pending=[];\n' + typ + '\n' + script + '\n</script></body></html>')
open('promo-v.html', 'w').write(html)

rj = open('render.js').read()
rj = rj.replace("viewport: { width: 1920, height: 1080 }", "viewport: { width: +(process.env.W||1920), height: +(process.env.H||1080) }")
rj = rj.replace("'promo.html'", "(process.env.FILE||'promo.html')").replace("`stills/t${", "`stills/${process.env.P||''}t${")
open('render.js', 'w').write(rj)
print('ok')
