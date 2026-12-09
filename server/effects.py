"""Frame-indexed spatial effects shared by original and sequence exports."""


def validate(items, width, height, count, error):
    if not isinstance(items, list) or len(items) > 100:
        raise error('画面效果最多支持 100 段。')
    for item in items:
        fields = ('startFrame', 'endFrame', 'x', 'y', 'width', 'height')
        if not isinstance(item, dict) or item.get('kind') not in ('zoom', 'mask') or any(
                type(item.get(key)) is not int for key in fields):
            raise error('画面效果参数无效。')
        if not (0 <= item['startFrame'] < item['endFrame'] <= count
                and 0 <= item['x'] < item['x'] + item['width'] <= width
                and 0 <= item['y'] < item['y'] + item['height'] <= height):
            raise error('效果的区域或时间超出范围。')
    return items


def zoom_filter(graph, source, effects, start, end):
    zooms = [e for e in effects if e['kind'] == 'zoom' and e['startFrame'] < end and e['endFrame'] > start]
    if not zooms:
        return source
    cuts = sorted({max(start, e['startFrame']) for e in zooms} | {min(end, e['endFrame']) for e in zooms})
    spans = []
    for a, b in zip(cuts, cuts[1:]):
        active = next((e for e in reversed(zooms) if e['startFrame'] <= a < e['endFrame']), None)
        if active:
            spans.append((a - start, b - start, active))

    # One mapping table for the entire picture even when many zooms overlap.
    # perspective's 'in' is one-based; the generic timeline's 'n' is zero-based.
    def coordinate(values):
        if len(set(values)) == 1:
            return str(values[0])

        def branch(lo, hi):
            if hi - lo == 1:
                return str(values[lo])
            mid = (lo + hi) // 2
            return f'if(lte(in,{spans[mid-1][1]}),{branch(lo, mid)},{branch(mid, hi)})'
        return branch(0, len(values))

    coords = []
    for i in range(4):
        for axis, size, far in [('x', 'width', i % 2), ('y', 'height', i // 2)]:
            expr = coordinate([e[axis] + far * e[size] for _, _, e in spans])
            coords.append(f"{axis}{i}='{expr}'")
    enable = '+'.join(f'between(n,{a},{b-1})' for a, b, _ in spans)
    mode = 'frame' if any('if(' in c for c in coords) else 'init'
    graph.append(f"[{source}]perspective={':'.join(coords)}:eval={mode}:enable='{enable}'[zoomed]")
    return 'zoomed'


def mask_filter(graph, source, effects, start, end):
    filters = []
    for e in effects:
        if e['kind'] == 'mask' and e['startFrame'] < end and e['endFrame'] > start:
            first, last = max(start, e['startFrame']) - start, min(end, e['endFrame']) - start
            filters.append(f"drawbox=x={e['x']}:y={e['y']}:w={e['width']}:h={e['height']}:"
                           f"color=black:t=fill:enable='between(n,{first},{last-1})'")
    if not filters:
        return source
    graph.append(f"[{source}]{','.join(filters)}[masked]")
    return 'masked'
