"""Compare the published CV and the generated routes, using their visible HTML."""
import argparse
import json
import os
import re
import sys
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from difflib import SequenceMatcher
from html.parser import HTMLParser
from pathlib import Path
from tempfile import NamedTemporaryFile

CHECKS = Path(__file__).resolve().parent
ROOT = CHECKS.parents[2]
SECTIONS = ('about', 'publications', 'software', 'experience', 'education')
ENTRY_SECTIONS = SECTIONS[1:]
VOID = set('area base br col embed hr img input link meta param source track wbr'.split())
TEXT_BLOCKS = {'a', 'button', 'h1', 'h2', 'h3', 'p'}
HIDDEN_STYLE = re.compile(
    r'(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!\s*important\s*)?(?:;|$)',
    re.IGNORECASE,
)


def normalize(text):
    return ' '.join(text.split())


@dataclass(eq=False)
class Element:
    tag: str
    attrs: dict = field(default_factory=dict)
    children: list = field(default_factory=list)


class Parser(HTMLParser):
    def __init__(self, html):
        super().__init__()
        self.document = Element('document')
        self.stack = [self.document]
        self.feed(html)
        self.close()
        if len(self.stack) != 1:
            raise ValueError(f'Unclosed element <{self.stack[-1].tag}>')

    def handle_starttag(self, tag, attrs):
        node = Element(tag, dict(attrs))
        self.stack[-1].children.append(node)
        if tag not in VOID:
            self.stack.append(node)

    def handle_startendtag(self, tag, attrs):
        self.stack[-1].children.append(Element(tag, dict(attrs)))

    def handle_endtag(self, tag):
        if self.stack[-1].tag != tag:
            raise ValueError(f'Unexpected closing tag </{tag}>')
        self.stack.pop()

    def handle_data(self, data):
        self.stack[-1].children.append(data)


@dataclass
class Record:
    text: list
    links: list


class Page:
    def __init__(self, html, lang, published=False):
        self.document = Parser(html).document
        self.lang = lang
        self.published = published

    def visible(self, node):
        attrs = node.attrs
        classes = (attrs.get('class') or '').split()
        if node.tag in {'head', 'script', 'style', 'template', 'noscript'}:
            return False
        ko_only = self.published and 'data-ko-only' in attrs
        if (ko_only and self.lang != 'ko') or (not ko_only and 'hidden' in attrs):
            return False
        return (attrs.get('aria-hidden') != 'true'
                and not HIDDEN_STYLE.search(attrs.get('style') or '')
                and not {'hidden', 'invisible'}.intersection(classes)
                and ('sr-only' not in classes or 'focus:not-sr-only' in classes))

    def walk(self, node, excluded=frozenset(), visible_only=True):
        if node not in excluded and (not visible_only or self.visible(node)):
            yield node
            for child in node.children:
                if isinstance(child, Element):
                    yield from self.walk(child, excluded, visible_only)

    def override(self, node):
        if self.published and self.lang == 'ko':
            if 'data-lang-toggle' in node.attrs:
                return 'English'  # The published toggle labels the other language.
            return node.attrs.get('data-ko')
        return None

    def text(self, node):
        if not self.visible(node):
            return ''
        override = self.override(node)
        if override is not None:
            return override
        return ''.join(self.text(child) if isinstance(child, Element) else child for child in node.children)

    def segments(self, node, excluded):
        if node in excluded or not self.visible(node):
            return
        # The old masthead groups name and affiliation in two spans inside its h1.
        split_masthead = self.published and node.tag == 'h1'
        if self.override(node) is not None or (node.tag in TEXT_BLOCKS and not split_masthead):
            if value := normalize(self.text(node)):
                yield value
            return
        pending = ''
        for child in node.children:
            if isinstance(child, Element):
                if child in excluded or not self.visible(child):
                    continue
                if value := normalize(pending):
                    yield value
                pending = ''
                yield from self.segments(child, excluded)
            else:
                pending += child
        if value := normalize(pending):
            yield value

    def record(self, node, excluded=frozenset()):
        return Record(
            list(self.segments(node, excluded)),
            [(element.attrs['href'], normalize(self.text(element)))
             for element in self.walk(node, excluded)
             if element.tag == 'a' and 'href' in element.attrs],
        )

    def records(self, *, include_labels=True):
        elements = list(self.walk(self.document))
        visible = set(elements)
        all_elements = list(self.walk(self.document, visible_only=False))
        anchors = {}
        problems = []
        expected_anchors = {
            'main': 'main', 'section-nav': 'nav',
            **dict.fromkeys(('top', *SECTIONS), 'section'),
        }
        for id_, tag in expected_anchors.items():
            matches = [node for node in all_elements if node.attrs.get('id') == id_]
            if len(matches) != 1 or matches[0].tag != tag or matches[0] not in visible:
                problems.append(f'Expected one visible <{tag} id="{id_}">, found {len(matches)} matching IDs')
            else:
                anchors[id_] = matches[0]
        section_ids = [node.attrs.get('id') for node in elements if node.tag == 'section']
        if section_ids != ['top', *SECTIONS]:
            problems.append(f'Section IDs/order differ: {section_ids!r}')

        records = {}
        headings = {}
        for tag in ('header', 'footer'):
            matches = [node for node in elements if node.tag == tag]
            if len(matches) == 1:
                records[tag] = [self.record(matches[0])]
            else:
                problems.append(f'Expected one visible {tag}, found {len(matches)}')
        skip = [node for node in elements if node.tag == 'a' and node.attrs.get('href') == '#main']
        if len(skip) == 1:
            records['skip'] = [self.record(skip[0])]
        else:
            problems.append(f'Expected one skip link to #main, found {len(skip)}')

        for section in ('top', *SECTIONS):
            if section not in anchors:
                continue
            node = anchors[section]
            descendants = list(self.walk(node))
            tag = 'h1' if section == 'top' else 'h2'
            heading = [element for element in descendants if element.tag == tag]
            if len(heading) == 1:
                headings[section] = list(self.segments(heading[0], frozenset()))[0:1]
            else:
                problems.append(f'Expected one {tag} inside #{section}, found {len(heading)}')
            entries = [child for child in descendants if child.tag == 'li'] if section in ENTRY_SECTIONS else []
            record = self.record(node, set(entries))
            if section == 'about':
                labels = [child.attrs.get('data-ko-label' if self.published and self.lang == 'ko' else 'aria-label')
                          for child in descendants if child.tag == 'ul']
                if len(labels) != 1 or not labels[0]:
                    problems.append('Expected one labeled research interests list')
                elif include_labels:
                    record.text.append(normalize(labels[0]))
            records[section] = [record, *(self.record(entry) for entry in entries)]
        return records, headings, problems


def consume(segment, available):
    for index, candidate in enumerate(available):
        start = candidate.find(segment)
        if start >= 0:
            end = start + len(segment)
            available[index:index + 1] = [candidate[:start], candidate[end:]]
            return True
    return False


def unmatched(segments, other, *, split=False, joined_timeline=False):
    available = list(other)
    for segment in sorted(segments, key=len, reverse=True):
        if consume(segment, available):
            continue
        if split and ' · ' in segment:
            for part in segment.split(' · '):
                if not consume(part, available):
                    yield part
            continue
        if joined_timeline:
            date, separator, detail = segment.partition(' · ')
            trial = available.copy()
            if separator and consume(date, trial) and consume(detail, trial):
                available = trial
                continue
        yield segment


def compare(published, generated, lang):
    old, old_headings, old_problems = Page(published, lang, published=True).records()
    new, new_headings, new_problems = Page(generated, lang).records()
    problems = [f'Published {lang}: {problem}' for problem in old_problems]
    problems.extend(f'{lang}: {problem}' for problem in new_problems)
    differences = []
    for section in dict.fromkeys((*old, *new)):
        old_records, new_records = old.get(section, []), new.get(section, [])
        extra = new_records[len(old_records):]
        fixed = section in {'header', 'footer', 'skip'}
        if (len(new_records) < len(old_records) or (fixed and extra)
                or any(not record.text and not record.links for record in extra)):
            problems.append(f'{lang} {section}: record count {len(old_records)} → {len(new_records)}')
        if section in old_headings and old_headings[section] != new_headings.get(section):
            problems.append(f'{lang} #{section}: expected heading {old_headings[section]!r}, got {new_headings.get(section)!r}')
        if extra and not fixed:
            old_records = old_records + [Record([], []) for _ in extra]
        for index, (before, after) in enumerate(zip(old_records, new_records)):
            at = f'{section}[{index}]'
            differences.extend((lang, 'missing', text, at, '')
                               for text in unmatched(before.text, after.text, split=True))
            joined = section in {'experience', 'education'} and index > 0
            differences.extend((lang, 'added', text, at, '')
                               for text in unmatched(after.text, before.text, joined_timeline=joined))
            matcher = SequenceMatcher(a=before.links, b=after.links, autojunk=False)
            for operation, start, end, new_start, new_end in matcher.get_opcodes():
                if operation != 'equal':
                    differences.extend((lang, 'link-missing', href, at, label) for href, label in before.links[start:end])
                    differences.extend((lang, 'link-added', href, at, label) for href, label in after.links[new_start:new_end])
    return differences, problems


def reconcile(differences, expected):
    lookup = defaultdict(list)
    for entry in expected:
        lang, kind = entry['lang'], entry['kind']
        if lang not in {'en', 'ko'} or kind not in {'missing', 'added', 'link-missing', 'link-added'}:
            raise ValueError(f'Invalid expected difference: {entry!r}')
        key = 'href' if kind.startswith('link-') else 'text'
        if entry.keys() - {'at'} != {'lang', 'kind', key, 'reason'} or not all(
                isinstance(value, str) and value.strip() for value in entry.values()):
            raise ValueError(f'Invalid expected difference: {entry!r}')
        lookup[lang, kind, entry[key], entry.get('at')].append(entry['reason'])
    explained, problems = [], []
    for lang, kind, value, at, label in differences:
        message = f'{lang} {at} {kind}: {value}'
        if label:
            message += f' [{label}]'
        reasons = lookup.get((lang, kind, value, at)) or lookup.get((lang, kind, value, None))
        if reasons:
            explained.append(f'{message} ({reasons.pop(0)})')
        else:
            problems.append(message)
    for (lang, kind, value, at), reasons in lookup.items():
        scope = f' at {at}' if at is not None else ''
        problems.extend(f'{lang} stale expected {kind}{scope}: {value} ({reason})' for reason in reasons)
    return explained, problems


def write_segments(destination, generated):
    protected = [ROOT / path for path in ('kit/site/checks', 'index.html', 'ko', '_astro', 'fonts', 'kit/paper-kit')]
    lexical = Path(os.path.abspath(destination))
    destination = destination.parent.resolve() / destination.name
    if any(blocked in (path, *path.parents) for path in (lexical, destination) for blocked in protected):
        raise ValueError(f'Refusing --segments output in a protected path: {destination}')
    segments = {}
    for lang, html in generated.items():
        records, _, _ = Page(html, lang).records(include_labels=False)
        segments[lang] = []
        for name, entries in records.items():
            if name == 'skip':
                selector = 'a[href="#main"]'
            else:
                selector = name if name in {'header', 'footer'} else '#' + name
            for index, record in enumerate(entries):
                segments[lang].append({
                    'selector': f'{selector} > ul > li:nth-of-type({index})' if index else selector,
                    'excludeEntries': not index and name in ENTRY_SECTIONS,
                    'segments': Counter(record.text),
                    'links': record.links,
                })
    with NamedTemporaryFile(mode='w', encoding='utf-8', dir=destination.parent, delete=False) as file:
        temporary = Path(file.name)
        try:
            json.dump(segments, file, ensure_ascii=False, indent=2)
            file.write('\n')
            file.close()
            # Link the complete file exclusively. A competing writer cannot replace it.
            os.link(temporary, destination)
        finally:
            temporary.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--segments', type=Path, help='write expected rendered text and links to a new JSON file')
    options = parser.parse_args()
    published = (CHECKS / 'published-9b8d1a8.html.fixture').read_text(encoding='utf-8')
    expected = json.loads((CHECKS / 'content-diff-expected.json').read_text(encoding='utf-8'))
    generated = {lang: (ROOT / file).read_text(encoding='utf-8')
                 for lang, file in [('en', 'index.html'), ('ko', 'ko/index.html')]}
    differences, problems = [], []
    for lang, html in generated.items():
        found, errors = compare(published, html, lang)
        differences.extend(found)
        problems.extend(errors)
    explained, unexpected = reconcile(differences, expected)
    problems.extend(unexpected)
    for difference in explained:
        print(difference)
    for problem in problems:
        print(problem, file=sys.stderr)
    if options.segments and not problems:
        write_segments(options.segments, generated)
    print(f'CONTENT-DIFF: {"FAIL" if problems else "PASS"} ({len(explained)} explained)')
    return int(bool(problems))


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, TypeError) as error:
        sys.exit(f'CONTENT-DIFF: FAIL ({error})')
