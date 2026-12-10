#!/usr/bin/env python3
"""A small, key-free quality check for two engines serving the same model.

quickbench.py says whether an engine is fast and not broken; its quality cases
are easy enough that every engine passes them. This is harder and still
machine-graded, so it needs no judge model:

  code     16 small Python tasks, each graded by running hidden asserts
  puzzles  24 generated problems with exact answers (modular arithmetic, dates,
           base conversion, counting, recurrences, overlapping matches, medians,
           inclusion-exclusion), the same problems on every run (fixed seed)

Both run at a stated reasoning effort and the engine's own sampling defaults, so
it measures what a studio would get. One sample per task: a gap of a task or two
between engines is noise, not a verdict.

  python3 minieval.py --label X --base http://HOST:PORT --model ID [--effort high]
  python3 minieval.py --selfcheck          # the reference solutions pass their own tests
  python3 minieval.py --compare a.json b.json
"""
import argparse, concurrent.futures as cf, datetime, json, os, random, re, subprocess, sys, tempfile, time, urllib.request

# --------------------------------------------------------------------------- code
CODE = [
 ("parse_duration",
  "Write a Python function `parse_duration(s)` that converts a string like '1h30m15s', '45s', '2h', '90m' (any subset of hours, minutes, seconds, in that order, each a non-negative integer followed by h, m or s) into a total number of seconds (int). Raise ValueError for an empty string or anything that does not match.",
  "assert parse_duration('1h30m15s')==5415\nassert parse_duration('45s')==45\nassert parse_duration('2h')==7200\nassert parse_duration('90m')==5400\nassert parse_duration('0s')==0\nfor bad in ['','abc','1x','15s1h','1h 30m']:\n    try:\n        parse_duration(bad); raise SystemExit('no error for '+repr(bad))\n    except ValueError: pass\n",
  "import re\ndef parse_duration(s):\n    m=re.fullmatch(r'(?:(\\d+)h)?(?:(\\d+)m)?(?:(\\d+)s)?',s)\n    if not s or not m: raise ValueError(s)\n    h,mi,se=(int(x or 0) for x in m.groups())\n    return h*3600+mi*60+se\n"),
 ("merge_intervals",
  "Write a Python function `merge_intervals(intervals)` taking a list of [start, end] pairs (ints, start<=end, any order) and returning the merged list sorted by start. Intervals that overlap or touch (end of one equals start of the next) are merged. Do not mutate the input.",
  "assert merge_intervals([[1,3],[2,6],[8,10],[15,18]])==[[1,6],[8,10],[15,18]]\nassert merge_intervals([[1,4],[4,5]])==[[1,5]]\nassert merge_intervals([])==[]\nassert merge_intervals([[5,7],[1,2],[2,3]])==[[1,3],[5,7]]\nx=[[3,4],[1,2]]; merge_intervals(x); assert x==[[3,4],[1,2]]\nassert merge_intervals([[1,10],[2,3],[4,5]])==[[1,10]]\n",
  "def merge_intervals(iv):\n    out=[]\n    for a,b in sorted(([x,y] for x,y in iv)):\n        if out and a<=out[-1][1]: out[-1][1]=max(out[-1][1],b)\n        else: out.append([a,b])\n    return out\n"),
 ("roman_to_int",
  "Write a Python function `roman_to_int(s)` converting a valid Roman numeral (I, V, X, L, C, D, M with the usual subtractive pairs) to an int. Raise ValueError if the string is empty, has a character outside those seven, or is not in canonical form (for example 'IIII', 'VX', 'IC' are invalid).",
  "assert roman_to_int('MCMXCIV')==1994\nassert roman_to_int('III')==3\nassert roman_to_int('LVIII')==58\nassert roman_to_int('IX')==9\nassert roman_to_int('MMMCMXCIX')==3999\nfor bad in ['','IIII','VX','IC','ABC','IIX','XM']:\n    try:\n        roman_to_int(bad); raise SystemExit('no error for '+repr(bad))\n    except ValueError: pass\n",
  "import re\ndef roman_to_int(s):\n    if not s or not re.fullmatch(r'M{0,3}(CM|CD|D?C{0,3})(XC|XL|L?X{0,3})(IX|IV|V?I{0,3})',s): raise ValueError(s)\n    v={'I':1,'V':5,'X':10,'L':50,'C':100,'D':500,'M':1000}\n    t=0\n    for i,c in enumerate(s):\n        t+= -v[c] if i+1<len(s) and v[c]<v[s[i+1]] else v[c]\n    return t\n"),
 ("longest_palindrome",
  "Write a Python function `longest_palindrome(s)` returning the longest palindromic substring of s (case-sensitive). If several have the same maximum length, return the one that starts earliest. For an empty string return ''.",
  "assert longest_palindrome('babad')=='bab'\nassert longest_palindrome('cbbd')=='bb'\nassert longest_palindrome('a')=='a'\nassert longest_palindrome('')==''\nassert longest_palindrome('abcd')=='a'\nassert longest_palindrome('forgeeksskeegfor')=='geeksskeeg'\nassert longest_palindrome('aacabdkacaa')=='aca'\n",
  "def longest_palindrome(s):\n    best=''\n    for i in range(len(s)):\n        for j in range(i+len(best)+1,len(s)+1):\n            t=s[i:j]\n            if t==t[::-1]: best=t\n    return best\n"),
 ("toposort",
  "Write a Python function `toposort(n, edges)` for a directed graph with nodes 0..n-1 and edges as (a, b) pairs meaning a must come before b. Return the topological order as a list; whenever several nodes are available, take the smallest number first. If the graph has a cycle return None.",
  "assert toposort(4,[(0,1),(0,2),(1,3),(2,3)])==[0,1,2,3]\nassert toposort(3,[(2,1),(1,0)])==[2,1,0]\nassert toposort(3,[(0,1),(1,2),(2,0)]) is None\nassert toposort(5,[])==[0,1,2,3,4]\nassert toposort(6,[(5,2),(5,0),(4,0),(4,1),(2,3),(3,1)])==[4,5,0,2,3,1]\nassert toposort(1,[(0,0)]) is None\n",
  "import heapq\ndef toposort(n,edges):\n    adj=[[] for _ in range(n)]; deg=[0]*n\n    for a,b in edges: adj[a].append(b); deg[b]+=1\n    h=[i for i in range(n) if deg[i]==0]; heapq.heapify(h); out=[]\n    while h:\n        x=heapq.heappop(h); out.append(x)\n        for y in adj[x]:\n            deg[y]-=1\n            if deg[y]==0: heapq.heappush(h,y)\n    return out if len(out)==n else None\n"),
 ("calc",
  "Write a Python function `calc(expr)` that evaluates an arithmetic expression string containing non-negative integers and decimals, the operators + - * /, parentheses, unary minus (as in '-3' or '2*-(1+1)'), and arbitrary spaces. Standard precedence, left associativity. Return a float. Do not use eval, exec or ast. Division by zero should raise ZeroDivisionError.",
  "assert abs(calc('1 + 2 * 3')-7)<1e-9\nassert abs(calc('(1+2)*3')-9)<1e-9\nassert abs(calc('-3 + 5')-2)<1e-9\nassert abs(calc('2*-(1+1)')+4)<1e-9\nassert abs(calc('10/4')-2.5)<1e-9\nassert abs(calc('8/2/2')-2)<1e-9\nassert abs(calc('2 - 3 - 4')+5)<1e-9\nassert abs(calc('1.5*4')-6)<1e-9\nassert abs(calc('--2')-2)<1e-9\ntry:\n    calc('1/0'); raise SystemExit('no error')\nexcept ZeroDivisionError: pass\n",
  "import re\ndef calc(e):\n    t=re.findall(r'\\d+\\.?\\d*|[-+*/()]',e); i=0\n    def peek():\n        return t[i] if i<len(t) else None\n    def expr():\n        nonlocal i\n        v=term()\n        while peek() in ('+','-'):\n            op=t[i]; i+=1; r=term(); v = v+r if op=='+' else v-r\n        return v\n    def term():\n        nonlocal i\n        v=unary()\n        while peek() in ('*','/'):\n            op=t[i]; i+=1; r=unary(); v = v*r if op=='*' else v/r\n        return v\n    def unary():\n        nonlocal i\n        if peek()=='-': i+=1; return -unary()\n        if peek()=='+': i+=1; return unary()\n        if peek()=='(':\n            i+=1; v=expr(); i+=1; return v\n        v=float(t[i]); i+=1; return v\n    return float(expr())\n"),
 ("LRUCache",
  "Write a Python class `LRUCache` with `__init__(self, capacity)`, `get(self, key)` returning the value or -1 if absent (a get marks the key most recently used), and `put(self, key, value)` which inserts or updates (marking it most recently used) and evicts the least recently used key when the size would exceed capacity. Capacity is at least 1.",
  "c=LRUCache(2)\nc.put(1,1); c.put(2,2)\nassert c.get(1)==1\nc.put(3,3)\nassert c.get(2)==-1\nc.put(4,4)\nassert c.get(1)==-1 and c.get(3)==3 and c.get(4)==4\nc=LRUCache(1)\nc.put(1,1); c.put(1,5)\nassert c.get(1)==5\nc.put(2,2)\nassert c.get(1)==-1 and c.get(2)==2\nc=LRUCache(2)\nc.put(1,1); c.put(2,2); c.put(1,10); c.put(3,3)\nassert c.get(2)==-1 and c.get(1)==10\n",
  "from collections import OrderedDict\nclass LRUCache:\n    def __init__(s,c): s.c=c; s.d=OrderedDict()\n    def get(s,k):\n        if k not in s.d: return -1\n        s.d.move_to_end(k); return s.d[k]\n    def put(s,k,v):\n        s.d[k]=v; s.d.move_to_end(k)\n        if len(s.d)>s.c: s.d.popitem(last=False)\n"),
 ("count_islands",
  "Write a Python function `count_islands(grid)` where grid is a list of strings of '1' (land) and '0' (water). Return the number of islands, where land cells connect horizontally and vertically (not diagonally). An empty grid has 0 islands. Do not mutate the input and do not use recursion deeper than necessary for a 200x200 grid.",
  "assert count_islands(['11000','11000','00100','00011'])==3\nassert count_islands([])==0\nassert count_islands(['000'])==0\nassert count_islands(['101','010','101'])==5\nassert count_islands(['1'*200]*200)==1\ng=['1'*3,'1'*3]; count_islands(g); assert g==['111','111']\n",
  "def count_islands(g):\n    R=len(g); C=len(g[0]) if R else 0; seen=set(); n=0\n    for r in range(R):\n        for c in range(C):\n            if g[r][c]=='1' and (r,c) not in seen:\n                n+=1; st=[(r,c)]; seen.add((r,c))\n                while st:\n                    a,b=st.pop()\n                    for x,y in ((a+1,b),(a-1,b),(a,b+1),(a,b-1)):\n                        if 0<=x<R and 0<=y<C and g[x][y]=='1' and (x,y) not in seen: seen.add((x,y)); st.append((x,y))\n    return n\n"),
 ("next_permutation",
  "Write a Python function `next_permutation(a)` that takes a list of ints (possibly with duplicates) and returns a NEW list holding the next lexicographically greater permutation; if `a` is already the greatest arrangement, return the sorted ascending list. Do not mutate the input.",
  "assert next_permutation([1,2,3])==[1,3,2]\nassert next_permutation([3,2,1])==[1,2,3]\nassert next_permutation([1,1,5])==[1,5,1]\nassert next_permutation([1,3,2])==[2,1,3]\nassert next_permutation([])==[]\nassert next_permutation([2,2,2])==[2,2,2]\nassert next_permutation([1,5,8,4,7,6,5,3,1])==[1,5,8,5,1,3,4,6,7]\nx=[1,2,3]; next_permutation(x); assert x==[1,2,3]\n",
  "def next_permutation(a):\n    a=list(a); i=len(a)-2\n    while i>=0 and a[i]>=a[i+1]: i-=1\n    if i<0: return sorted(a)\n    j=len(a)-1\n    while a[j]<=a[i]: j-=1\n    a[i],a[j]=a[j],a[i]; a[i+1:]=reversed(a[i+1:]); return a\n"),
 ("wrap_text",
  "Write a Python function `wrap_text(s, width)` that splits s on whitespace and greedily packs words into lines, each at most `width` characters with single spaces between words, returning the list of lines. A word longer than width goes alone on its own line (not split). An empty or all-whitespace string gives [].",
  "assert wrap_text('the quick brown fox',10)==['the quick','brown fox']\nassert wrap_text('',5)==[]\nassert wrap_text('   ',5)==[]\nassert wrap_text('a bb ccc dddd',4)==['a bb','ccc','dddd']\nassert wrap_text('supercalifragilistic is long',8)==['supercalifragilistic','is long']\nassert wrap_text('aa bb',5)==['aa bb']\nassert wrap_text('aa bb',4)==['aa','bb']\n",
  "def wrap_text(s,w):\n    out=[]; cur=''\n    for x in s.split():\n        if not cur: cur=x\n        elif len(cur)+1+len(x)<=w: cur+=' '+x\n        else: out.append(cur); cur=x\n    if cur: out.append(cur)\n    return out\n"),
 ("rle_decode",
  "Write a Python function `rle_decode(s)` that expands run-length encoding where each run is a positive decimal count (possibly several digits) followed by one non-digit character: '3a10b' -> 'aaabbbbbbbbbb'. The empty string decodes to ''. Raise ValueError if the input is malformed (a count with no character after it, a character with no count, or a count of 0).",
  "assert rle_decode('3a10b')=='aaabbbbbbbbbb'\nassert rle_decode('')==''\nassert rle_decode('1a1b1c')=='abc'\nassert rle_decode('12z')=='z'*12\nassert rle_decode('2 3-')=='  ---'\nfor bad in ['a','3','3a2','0a','a3','3a b']:\n    try:\n        rle_decode(bad); raise SystemExit('no error for '+repr(bad))\n    except ValueError: pass\n",
  "import re\ndef rle_decode(s):\n    if s=='': return ''\n    p=re.findall(r'(\\d+)(\\D)',s)\n    if ''.join(a+b for a,b in p)!=s or any(int(a)==0 for a,b in p): raise ValueError(s)\n    return ''.join(b*int(a) for a,b in p)\n"),
 ("min_window",
  "Write a Python function `min_window(s, t)` returning the shortest substring of s that contains every character of t with at least its multiplicity in t (so for t='aab' the substring needs two a's and a b). If none exists, or t is empty, return ''. If several shortest windows exist return the leftmost.",
  "assert min_window('ADOBECODEBANC','ABC')=='BANC'\nassert min_window('a','a')=='a'\nassert min_window('a','aa')==''\nassert min_window('abc','')==''\nassert min_window('aaflslflsldkalskaaa','aaa')=='aaa'\nassert min_window('aabdec','abc')=='abdec'\nassert min_window('bbaa','aba')=='baa'\nassert min_window('xyz','abc')==''\n",
  "from collections import Counter\ndef min_window(s,t):\n    if not t: return ''\n    need=Counter(t); best=''\n    for i in range(len(s)):\n        for j in range(i+len(t),len(s)+1):\n            c=Counter(s[i:j])\n            if all(c[k]>=v for k,v in need.items()):\n                if not best or j-i<len(best): best=s[i:j]\n                break\n    return best\n"),
 ("flatten",
  "Write a Python function `flatten(obj)` that flattens nested dicts and lists into a single dict of string keys. Dict keys are joined with '.', list items add '[i]' (their index) directly after the key so far: {'a':{'b':[1,{'c':2}]}} -> {'a.b[0]':1,'a.b[1].c':2}. Scalars (anything that is not a dict or list) are leaves. Empty dicts and empty lists are leaves with their value kept ({} or []). A top-level scalar returns {'':obj}.",
  "assert flatten({'a':{'b':[1,{'c':2}]}})=={'a.b[0]':1,'a.b[1].c':2}\nassert flatten({})=={'':{}}\nassert flatten({'a':[]})=={'a':[]}\nassert flatten({'a':{}})=={'a':{}}\nassert flatten([1,[2,3]])=={'[0]':1,'[1][0]':2,'[1][1]':3}\nassert flatten(5)=={'':5}\nassert flatten({'x':1,'y':{'z':None}})=={'x':1,'y.z':None}\n",
  "def flatten(o):\n    out={}\n    def go(p,v):\n        if isinstance(v,dict) and v:\n            for k,x in v.items(): go(p+('.' if p else '')+str(k),x)\n        elif isinstance(v,list) and v:\n            for i,x in enumerate(v): go(p+f'[{i}]',x)\n        else: out[p]=v\n    go('',o); return out\n"),
 ("spiral",
  "Write a Python function `spiral(m)` taking a non-empty or empty rectangular matrix (list of lists) and returning its elements in clockwise spiral order starting at the top-left, as a flat list. Handle one row, one column, and the empty matrix (return []).",
  "assert spiral([[1,2,3],[4,5,6],[7,8,9]])==[1,2,3,6,9,8,7,4,5]\nassert spiral([[1,2,3,4],[5,6,7,8],[9,10,11,12]])==[1,2,3,4,8,12,11,10,9,5,6,7]\nassert spiral([[1],[2],[3]])==[1,2,3]\nassert spiral([[1,2,3]])==[1,2,3]\nassert spiral([])==[]\nassert spiral([[1,2],[3,4],[5,6]])==[1,2,4,6,5,3]\n",
  "def spiral(m):\n    out=[]\n    m=[r[:] for r in m]\n    while m and m[0]:\n        out+=m.pop(0)\n        m=[list(r) for r in zip(*m)][::-1] if m else m\n    return out\n"),
 ("edit_distance",
  "Write a Python function `edit_distance(a, b)` returning the Levenshtein distance (insertions, deletions and substitutions each cost 1) between two strings.",
  "assert edit_distance('kitten','sitting')==3\nassert edit_distance('','abc')==3\nassert edit_distance('abc','')==3\nassert edit_distance('','')==0\nassert edit_distance('flaw','lawn')==2\nassert edit_distance('intention','execution')==5\nassert edit_distance('same','same')==0\n",
  "def edit_distance(a,b):\n    p=list(range(len(b)+1))\n    for i,x in enumerate(a,1):\n        c=[i]\n        for j,y in enumerate(b,1): c.append(min(p[j]+1,c[j-1]+1,p[j-1]+(x!=y)))\n        p=c\n    return p[-1]\n"),
 ("word_break_count",
  "Write a Python function `word_break_count(s, words)` returning the number of distinct ways to split s into a sequence of words from the list `words` (words may be reused; two splits are different if they cut at different places or use different words). The empty string has exactly 1 way. Return an int. Make it efficient enough for len(s) up to 2000.",
  "assert word_break_count('catsanddog',['cat','cats','and','sand','dog'])==2\nassert word_break_count('',['a'])==1\nassert word_break_count('aaaa',['a','aa'])==5\nassert word_break_count('abc',['a','b'])==0\nassert word_break_count('pineapplepenapple',['apple','pen','applepen','pine','pineapple'])==3\nassert word_break_count('a'*2000,['a','aa'])>10**100\n",
  "def word_break_count(s,words):\n    ws=set(words); L=sorted({len(w) for w in ws}); d=[0]*(len(s)+1); d[0]=1\n    for i in range(1,len(s)+1):\n        for l in L:\n            if l<=i and s[i-l:i] in ws: d[i]+=d[i-l]\n    return d[-1]\n"),
]

def run_code(prompt_name, src, tests):
    with tempfile.NamedTemporaryFile("w", suffix=".py", delete=False) as f:
        f.write(src + "\n\n" + tests); p = f.name
    try:
        r = subprocess.run([sys.executable, "-I", p], capture_output=True, text=True, timeout=20)
        return r.returncode == 0, (r.stderr or r.stdout)[-200:]
    except subprocess.TimeoutExpired:
        return False, "timeout"
    finally:
        os.unlink(p)

def extract_code(text):
    blocks = re.findall(r"```(?:python|py)?\s*\n(.*?)```", text or "", re.S)
    return max(blocks, key=len) if blocks else (text or "")

# ------------------------------------------------------------------------ puzzles
def puzzles():
    R = random.Random(20261210); P = []
    for _ in range(3):
        a, b, m = R.randint(3, 99999), R.randint(10**6, 10**9), R.randint(10**4, 10**6)
        P.append((f"Compute {a}^{b} mod {m}.", str(pow(a, b, m))))
    for _ in range(3):
        d0 = datetime.date(R.randint(1990, 2030), R.randint(1, 12), R.randint(1, 28)); n = R.randint(1000, 60000)
        P.append((f"What day of the week is it {n} days after {d0.isoformat()}? (Proleptic Gregorian calendar.) Answer with the English weekday name.", (d0 + datetime.timedelta(days=n)).strftime("%A")))
    for _ in range(3):
        n, base = R.randint(10**5, 10**9), R.choice([5, 7, 9, 12 - 3 + 4, 13])
        digs = "0123456789abc"; x, s = n, ""
        while x: s = digs[x % base] + s; x //= base
        P.append((f"Write the decimal number {n} in base {base} (digits above 9 as lowercase letters a, b, c). Answer with the digits only.", s))
    for _ in range(3):
        N, a, b = R.randint(10**5, 10**7), R.randint(3, 40), R.randint(3, 40)
        from math import gcd
        l = a * b // gcd(a, b); c = N // a + N // b - 2 * (N // l)
        P.append((f"How many integers n with 1 <= n <= {N} are divisible by exactly one of {a} and {b} (divisible by one but not both)?", str(c)))
    for _ in range(3):
        a0, a1, k = R.randint(1, 9), R.randint(1, 9), R.randint(1, 5); x, y = a0, a1
        for _ in range(2, 21): x, y = y, 3 * y - 2 * x + k
        P.append((f"A sequence has a_0 = {a0}, a_1 = {a1}, and a_n = 3*a_(n-1) - 2*a_(n-2) + {k} for n >= 2. What is a_20?", str(y)))
    for _ in range(3):
        s = "".join(R.choice("ab") for _ in range(48)); pat = R.choice(["aba", "abab", "aab", "baab"])
        c = sum(1 for i in range(len(s) - len(pat) + 1) if s[i:i + len(pat)] == pat)
        P.append((f"How many times does the substring '{pat}' occur in the string '{s}'? Occurrences may overlap. Count carefully.", str(c)))
    for _ in range(3):
        xs = [R.randint(-50, 200) for _ in range(R.choice([13, 15, 17]))]; med = sorted(xs)[len(xs) // 2]
        P.append((f"What is the median of these numbers: {', '.join(map(str, xs))}?", str(med)))
    for _ in range(3):
        from fractions import Fraction as F
        r1, r2, r3 = R.randint(2, 9), R.randint(3, 11), R.randint(2, 7)
        cap = R.randint(100, 400)
        t = F(cap) / (F(1, r1) * 60 + F(1, r2) * 60 - F(1, r3) * 60) if False else None
        # tank problem with exact fractions: two taps fill, one drains, rates in litres/minute
        f1, f2, dr = R.randint(11, 40), R.randint(11, 40), R.randint(3, 10)
        net = f1 + f2 - dr; mins = F(cap, net)
        P.append((f"A tank holds {cap} litres and starts empty. Two taps fill it at {f1} and {f2} litres per minute, and a drain removes {dr} litres per minute, all at the same time. How many minutes until it is exactly full? Give the answer as a reduced fraction a/b, or as an integer if it is whole.",
                  str(mins.numerator) if mins.denominator == 1 else f"{mins.numerator}/{mins.denominator}"))
    return P

def grade_puzzle(ans_text, truth):
    m = re.findall(r"ANSWER:\s*(.+)", ans_text or "")
    got = (m[-1] if m else (ans_text or "").strip().splitlines()[-1] if (ans_text or "").strip() else "").strip().strip("`*. ").lower()
    got = got.replace(",", "") if re.fullmatch(r"[\d,]+", got) else got
    return got == truth.lower(), got

# --------------------------------------------------------------------------- run
def chat(base, model, content, effort, max_tokens, timeout=1500):
    body = {"model": model, "messages": [{"role": "user", "content": content}], "max_tokens": max_tokens}
    if effort: body["reasoning_effort"] = effort
    req = urllib.request.Request(base + "/v1/chat/completions", json.dumps(body).encode(), {"Content-Type": "application/json"})
    t = time.time()
    r = json.load(urllib.request.urlopen(req, timeout=timeout))
    return r["choices"][0]["message"].get("content") or "", r["usage"]["completion_tokens"], time.time() - t, r["choices"][0].get("finish_reason")

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--label"); ap.add_argument("--base", default="http://localhost:8091"); ap.add_argument("--model", default="local-qwen")
    ap.add_argument("--effort", default="high"); ap.add_argument("--max-tokens", type=int, default=12000)
    ap.add_argument("--workers", type=int, default=4); ap.add_argument("--out", default=os.path.expanduser("~/bench-results"))
    ap.add_argument("--selfcheck", action="store_true"); ap.add_argument("--compare", nargs="+")
    a = ap.parse_args()
    if a.selfcheck:
        bad = 0
        for name, _, tests, ref in CODE:
            ok, err = run_code(name, ref, tests); bad += not ok
            print(("ok  " if ok else "FAIL"), name, "" if ok else err)
        for q, t in puzzles(): pass
        print("puzzles:", len(puzzles()), "| code:", len(CODE), "| failures:", bad); sys.exit(1 if bad else 0)
    if a.compare:
        rows = [json.load(open(p)) for p in a.compare]
        print(f"{'':28}" + "".join(f"{r['label'][:24]:>26}" for r in rows))
        for k in ("code_pass", "puzzle_pass", "total_pass", "mean_completion_tokens", "wall_s"):
            print(f"{k:28}" + "".join(f"{r[k]:>26}" for r in rows))
        names = [x["name"] for x in rows[0]["items"]]
        for i, n in enumerate(names):
            marks = [("pass" if r["items"][i]["ok"] else "FAIL") for r in rows]
            if len(set(marks)) > 1: print(f"  differs: {n:24}" + "".join(f"{m:>26}" for m in marks))
        return
    jobs = []
    for name, prompt, tests, _ in CODE:
        jobs.append(("code", name, prompt + "\n\nReply with a single ```python code block containing the complete function (or class) and any imports it needs, and nothing else.", tests))
    for i, (q, truth) in enumerate(puzzles()):
        jobs.append(("puzzle", f"puzzle{i:02d}", q + "\n\nWork it out, then put the final answer alone on the last line as `ANSWER: <answer>`.", truth))
    def one(j):
        kind, name, prompt, check = j
        try:
            text, toks, dt, fin = chat(a.base, a.model, prompt, a.effort, a.max_tokens)
        except Exception as e:
            return {"kind": kind, "name": name, "ok": False, "detail": "request failed: " + str(e)[:120], "tokens": 0, "s": 0}
        if kind == "code":
            ok, detail = run_code(name, extract_code(text), check)
        else:
            ok, detail = grade_puzzle(text, check); detail = f"got {detail!r} want {check!r}"
        return {"kind": kind, "name": name, "ok": ok, "detail": detail if not ok else "", "tokens": toks, "s": round(dt, 1), "finish": fin}
    t0 = time.time(); items = []
    with cf.ThreadPoolExecutor(a.workers) as ex:
        for r in ex.map(one, jobs):
            items.append(r); print(("pass " if r["ok"] else "FAIL ") + f"{r['name']:20} {r['tokens']:6} tok {r['s']:6.1f}s  {r['detail'][:110]}", flush=True)
    code_p = sum(r["ok"] for r in items if r["kind"] == "code"); puz_p = sum(r["ok"] for r in items if r["kind"] == "puzzle")
    res = {"label": a.label, "model": a.model, "base": a.base, "effort": a.effort, "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
           "code_pass": f"{code_p}/{len(CODE)}", "puzzle_pass": f"{puz_p}/{len(items) - len(CODE)}", "total_pass": f"{code_p + puz_p}/{len(items)}",
           "mean_completion_tokens": round(sum(r["tokens"] for r in items) / len(items)), "wall_s": round(time.time() - t0), "items": items}
    print(f"\ncode {res['code_pass']}  puzzles {res['puzzle_pass']}  total {res['total_pass']}  mean tokens {res['mean_completion_tokens']}  wall {res['wall_s']}s")
    os.makedirs(a.out, exist_ok=True)
    p = os.path.join(a.out, f"minieval-{a.label}-{time.strftime('%Y%m%d-%H%M%S')}.json"); json.dump(res, open(p, "w"), indent=1); print("wrote", p)

if __name__ == "__main__":
    main()
