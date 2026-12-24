p = r'E:\web\huihui\gemini-3d-kit\_pet-the-cat.html'
lines = open(p, encoding='utf-8').read().split('\n')
for a,b in [(1,100),(3960,4105),(4575,4651)]:
    print('===',a,b,'===')
    for i in range(a, min(b,len(lines))+1):
        s=lines[i-1]
        if len(s)>400: s=s[:400]+'...'
        print(i, s)
