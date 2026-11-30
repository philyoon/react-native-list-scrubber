import { mockReactions, mockScrollTo, mockTimings } from './support';
import { act, renderHook } from '@testing-library/react-native';
import { AccessibilityInfo, Platform } from 'react-native';
import { LIST_SCRUBBER_DEFAULTS, ListScrubber, useListScrubber } from '../index';

/** The list lays out as a real one does: a 600 pt viewport over 12,000 pt of rows, long enough for any bar */
function measure(list: ReturnType<typeof useListScrubber>) {
  return act(() => {
    list.listProps.onLayout({ nativeEvent: { layout: { height: 600 } } } as never);
    list.listProps.onContentSizeChange(390, 12000);
  });
}

describe('useListScrubber', () => {
  it('measures the list from its layout and content size', async () => {
    const { result } = await renderHook(() => useListScrubber());
    await act(() => {
      result.current.listProps.onLayout({ nativeEvent: { layout: { height: 600 } } } as never);
      result.current.listProps.onContentSizeChange(390, 12000);
    });
    expect(result.current.scrubberProps.viewportHeight.get()).toBe(600);
    expect(result.current.scrubberProps.contentHeight.get()).toBe(12000);
    expect(result.current.scrubberProps).toMatchObject({
      viewportHeight: result.current.scrubberProps.viewportHeight,
      contentHeight: result.current.scrubberProps.contentHeight,
      isDragging: result.current.isDragging, // the scrubber sets it; worklets can read it
    });
    expect(result.current.isDragging.get()).toBe(false);
    expect(result.current.listProps.scrollEventThrottle).toBe(16);
  });

  it("doesn't re-render the component calling it when the list is measured", async () => {
    let renders = 0;
    const { result } = await renderHook(() => {
      renders++;
      return useListScrubber();
    });
    const before = renders;
    const scrubberProps = result.current.scrubberProps;
    await act(() => {
      result.current.listProps.onLayout({ nativeEvent: { layout: { height: 600 } } } as never);
      result.current.listProps.onContentSizeChange(390, 12000);
    });
    expect(renders).toBe(before);
    expect(result.current.scrubberProps).toBe(scrubberProps);
  });
});

describe('useListScrubber details', () => {
  it('the scroll handler records the vertical offset', async () => {
    const { result } = await renderHook(() => useListScrubber());
    (result.current.listProps.onScroll as unknown as (e: unknown) => void)({ contentOffset: { y: 321 } });
    expect(result.current.scrollY.get()).toBe(321);
  });

  it('keeps the same list props between renders', async () => {
    const { result, rerender } = await renderHook(() => useListScrubber());
    const first = result.current.listProps;
    await rerender({});
    expect(result.current.listProps).toBe(first);
  });
});

it("useListScrubber calls the list's own handlers after its own", async () => {
  const onScroll = jest.fn();
  const onLayout = jest.fn();
  const onContentSizeChange = jest.fn();
  const { result } = await renderHook(() => useListScrubber({ onScroll, onLayout, onContentSizeChange }));
  const layout = { nativeEvent: { layout: { height: 600 } } } as never;
  await act(() => {
    result.current.listProps.onLayout(layout);
    result.current.listProps.onContentSizeChange(390, 12000);
    (result.current.listProps.onScroll as unknown as (e: unknown) => void)({ contentOffset: { y: 5 } });
  });
  expect(onLayout).toHaveBeenCalledWith(layout);
  expect(onContentSizeChange).toHaveBeenCalledWith(390, 12000);
  expect(onScroll).toHaveBeenCalledWith({ contentOffset: { y: 5 } });
  expect(result.current.scrubberProps.viewportHeight.get()).toBe(600);
  expect(result.current.scrubberProps.contentHeight.get()).toBe(12000);
});

// Android: the thumb's drag cancelled a drag the list began (it took the touch to stop a fling), and React
// Native sends no end for it, so the list's JS side would eat every tap; an animated 1 pt scroll sends a
// momentum end
describe('a list drag left open by the thumb', () => {
  // React Native's Jest preset reports version 1000.0.0 (its main branch, which ends a cancelled drag
  // itself); these cases are for a React Native below 0.89
  let constants: jest.SpyInstance;
  beforeEach(() => {
    const real = Platform.constants;
    constants = jest
      .spyOn(Platform, 'constants', 'get')
      .mockReturnValue({ ...real, reactNativeVersion: { major: 0, minor: 88, patch: 1 } } as never);
  });
  afterEach(() => constants.mockRestore());

  async function dragged({
    y = 500,
    content = 12000,
    beginDrag = true,
    endDrag = false,
    momentum = '',
  } = {}) {
    const hook = await renderHook(() => useListScrubber());
    await act(() => {
      hook.result.current.listProps.onLayout({ nativeEvent: { layout: { height: 600 } } } as never);
      hook.result.current.listProps.onContentSizeChange(390, content);
    });
    const handlers = hook.result.current.listProps.onScroll as unknown as {
      onBeginDrag: () => void;
      onEndDrag: (e: unknown) => void;
      onMomentumBegin: () => void;
      onMomentumEnd: () => void;
    } & ((e: unknown) => void);
    if (beginDrag) handlers.onBeginDrag();
    if (endDrag) handlers.onEndDrag({ velocity: { y: 0 } });
    if (momentum.includes('begin')) handlers.onMomentumBegin();
    if (momentum.includes('end')) handlers.onMomentumEnd();
    handlers({ contentOffset: { y } });
    // The hook's reactions, from the end: the drag's, the visibility's, then this one
    const reaction = mockReactions.at(-3)!;
    expect(reaction.prepare()).toBe(false); // it watches the thumb's drag, not dragging yet
    mockScrollTo.mockClear();
    return {
      start: () => reaction.react(true, false),
      end: () => reaction.react(false, true),
      calls: () => mockScrollTo.mock.calls.map((c) => c.slice(1)),
    };
  }

  it('on Android, when the thumb lets go, moves the list 1 pt off and animates it back', async () => {
    const os = jest.replaceProperty(Platform, 'OS', 'android');
    const list = await dragged();
    list.start();
    expect(list.calls()).toEqual([]); // not while the thumb drags
    list.end();
    expect(list.calls()).toEqual([
      [0, 499, false],
      [0, 500, true],
    ]);
    list.end(); // once: the drag is closed now
    expect(list.calls()).toHaveLength(2);
    os.restore();
  });

  it('also for a momentum left open with no drag reported (the list got the touch without intercepting it)', async () => {
    const os = jest.replaceProperty(Platform, 'OS', 'android');
    const list = await dragged({ beginDrag: false, momentum: 'begin' });
    list.end();
    expect(list.calls()).toEqual([
      [0, 499, false],
      [0, 500, true],
    ]);
    os.restore();
  });

  it('at the very top, off downwards', async () => {
    const os = jest.replaceProperty(Platform, 'OS', 'android');
    const list = await dragged({ y: 0 });
    list.end();
    expect(list.calls()).toEqual([
      [0, 1, false],
      [0, 0, true],
    ]);
    os.restore();
  });

  it('not when the list ended its drag and momentum, nor on a list that cannot scroll 1 pt, nor on iOS', async () => {
    const os = jest.replaceProperty(Platform, 'OS', 'android');
    const ended = await dragged({ endDrag: true });
    ended.end();
    expect(ended.calls()).toEqual([]);
    const coasted = await dragged({ endDrag: true, momentum: 'begin end' });
    coasted.end();
    expect(coasted.calls()).toEqual([]);
    const short = await dragged({ y: 0, content: 600 });
    short.end();
    expect(short.calls()).toEqual([]);
    os.restore();
    const ios = await dragged();
    ios.end();
    expect(ios.calls()).toEqual([]);
  });

  it('only below React Native 0.89, whose ScrollView ends a cancelled drag itself', async () => {
    const os = jest.replaceProperty(Platform, 'OS', 'android');
    const nudges = async (reactNativeVersion?: object) => {
      constants.mockReturnValue({ ...Platform.constants, reactNativeVersion } as never);
      const list = await dragged();
      list.end();
      return list.calls().length > 0;
    };
    expect(await nudges({ major: 0, minor: 88, patch: 1 })).toBe(true);
    expect(await nudges({ major: 0, minor: 89, patch: 0, prerelease: 'rc.0' })).toBe(false);
    expect(await nudges({ major: 0, minor: 90, patch: 0 })).toBe(false);
    expect(await nudges({ major: 1, minor: 0, patch: 0 })).toBe(false);
    expect(await nudges(undefined)).toBe(true); // no version reported: as before
    os.restore();
  });
});

describe('useListScrubber({ sections })', () => {
  const sections = [
    { offset: 0, label: 'A' },
    { offset: 500, label: 'M' },
  ] as const;

  it('hands the same sections to the scrubber and the pinned header', async () => {
    const { result } = await renderHook(() => useListScrubber({ sections }));
    expect(result.current.scrubberProps.sections).toBe(sections);
    expect(result.current.pinnedHeaderProps).toEqual({ scrollY: result.current.scrollY, sections });
  });

  it('without sections, scrubberProps has none', async () => {
    const { result } = await renderHook(() => useListScrubber());
    expect('sections' in result.current.scrubberProps).toBe(false);
    expect(result.current.pinnedHeaderProps.sections).toEqual([]);
  });

  it('types: labelAt still fits without hook sections, and is refused with them', async () => {
    const plain = (await renderHook(() => useListScrubber())).result.current;
    const withSections = (await renderHook(() => useListScrubber({ sections }))).result.current;
    const colors = { thumb: 'gray', thumbActive: 'red', bubble: 'black', bubbleText: 'white' };
    const ok = (
      <ListScrubber {...plain.scrubberProps} labelAt={() => 'x'} colors={colors} accessibilityLabel="s" />
    );
    const refused = (
      // @ts-expect-error sections (from the hook) and labelAt are mutually exclusive
      <ListScrubber
        {...withSections.scrubberProps}
        labelAt={() => 'x'}
        colors={colors}
        accessibilityLabel="s"
      />
    );
    expect([ok, refused]).toHaveLength(2);
  });

  it("types: onSectionChange's section keeps the sections' own type, extra fields included", async () => {
    const people = [
      { offset: 0, label: 'A', id: 'a1' },
      { offset: 500, label: 'B', id: 'b1' },
    ];
    const scrubber = (await renderHook(() => useListScrubber({ sections: people }))).result.current;
    const props = { ...scrubber.scrubberProps, accessibilityLabel: 's' };
    const viaHook = <ListScrubber {...props} onSectionChange={(_, section) => section.id.toUpperCase()} />;
    const byHand = (
      <ListScrubber
        scrollY={scrubber.scrollY}
        listRef={scrubber.listProps.ref}
        contentHeight={1000}
        viewportHeight={100}
        sections={people}
        accessibilityLabel="s"
        onSectionChange={(_, section) => section.id.toUpperCase()}
      />
    );
    const unknownField = (
      // @ts-expect-error the sections have no `title`
      <ListScrubber {...props} onSectionChange={(_, section) => section.title} />
    );
    expect([viaHook, byHand, unknownField]).toHaveLength(3);
  });

  it("types: onSectionChange's parameters are inferred when sections arrive in the spread", async () => {
    const scrubber = (await renderHook(() => useListScrubber({ sections }))).result.current;
    const colors = { thumb: 'gray', thumbActive: 'red', bubble: 'black', bubbleText: 'white' };
    // Under `strict` this fails to compile ("implicitly has an 'any' type") if the parameters aren't inferred
    const el = (
      <ListScrubber
        {...scrubber.scrubberProps}
        colors={colors}
        accessibilityLabel="s"
        onSectionChange={(index, section) => [index.toFixed(), section.label.toUpperCase()]}
      />
    );
    expect(el).toBeTruthy();
  });
});

describe('scrolling from code', () => {
  const sections = [
    { offset: 0, label: 'A' },
    { offset: 500, label: 'M' },
  ];
  async function measured(options = {}) {
    const hook = await renderHook(() => useListScrubber(options));
    await act(() => {
      hook.result.current.listProps.onLayout({ nativeEvent: { layout: { height: 600 } } } as never);
      hook.result.current.listProps.onContentSizeChange(390, 2000); // scrolls up to 1,400
    });
    return hook.result;
  }
  const uiFrame = () => act(() => jest.advanceTimersByTime(20)); // the scroll runs on the UI thread

  it('scrollToSection goes to the start of a section, without animating by default', async () => {
    const result = await measured({ sections });
    result.current.scrollToSection(1);
    await uiFrame();
    expect(mockScrollTo).toHaveBeenLastCalledWith(expect.anything(), 0, 500, false);
  });

  it('scrollToOffset clamps to the list and can animate', async () => {
    const result = await measured();
    result.current.scrollToOffset(5000, { animated: true });
    await uiFrame();
    expect(mockScrollTo).toHaveBeenLastCalledWith(expect.anything(), 0, 1400, true);
    result.current.scrollToOffset(-10);
    await uiFrame();
    expect(mockScrollTo).toHaveBeenLastCalledWith(expect.anything(), 0, 0, false);
  });

  it('scrollToSection warns, and stays put, for a section that does not exist', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      (await measured({ sections })).current.scrollToSection(5);
      (await measured()).current.scrollToSection(0);
      await uiFrame();
      expect(mockScrollTo).not.toHaveBeenCalled();
      expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([
        expect.stringContaining('scrollToSection(5) has no section to go to: there are 2'),
        expect.stringContaining('scrollToSection(0) has no section to go to: there are 0'),
      ]);
      const dev = __DEV__;
      (globalThis as unknown as { __DEV__: boolean }).__DEV__ = false;
      try {
        (await measured()).current.scrollToSection(0);
        expect(warn).toHaveBeenCalledTimes(2);
      } finally {
        (globalThis as unknown as { __DEV__: boolean }).__DEV__ = dev;
      }
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps the same functions between renders', async () => {
    const { result, rerender } = await renderHook(() => useListScrubber({ sections }));
    const { scrollToSection, scrollToOffset } = result.current;
    await rerender({});
    expect(result.current.scrollToSection).toBe(scrollToSection);
    expect(result.current.scrollToOffset).toBe(scrollToOffset);
  });
});

describe('useListScrubber({ topBar })', () => {
  type Hook = { current: ReturnType<typeof useListScrubber> };
  type BarOptions = {
    revealMs?: number;
    revealOnDragToTop?: boolean;
    onVisibilityChange?: (visibility: 'shown' | 'hidden') => void;
  };
  async function withBar(height = 100, bar: BarOptions = {}) {
    const hook = await renderHook(() => useListScrubber({ topBar: { height, ...bar } }));
    await measure(hook.result.current);
    const scroll = (y: number) =>
      (hook.result.current.listProps.onScroll as unknown as (e: unknown) => void)({ contentOffset: { y } });
    /** A finger starts a touch scroll: the bar follows a scroll up only then, or during the hook's own */
    const touch = () =>
      (hook.result.current.listProps.onScroll as unknown as { onBeginDrag: () => void }).onBeginDrag();
    /** What shows of the bar (a derived value: the mock computes it on render) */
    const visible = async () => {
      await hook.rerender({});
      return hook.result.current.topBar!.visibleHeight.get();
    };
    return { ...hook, scroll, touch, visible };
  }
  /** The finger lifts from the thumb: the hook's reaction to isDragging */
  const lift = (result: Hook) =>
    act(() => {
      result.current.isDragging.set(false);
      const reaction = mockReactions.at(-1)!;
      reaction.react(reaction.prepare(), true);
    });

  it('slides away as the list scrolls down, comes back on a scroll up, and shows at the top', async () => {
    const { scroll, touch, visible } = await withBar();
    expect(await visible()).toBe(100);
    touch();
    scroll(60);
    expect(await visible()).toBe(40);
    scroll(300);
    expect(await visible()).toBe(0); // all hidden, however far down
    scroll(250);
    expect(await visible()).toBe(50); // back by as much as the list scrolled up
    scroll(260);
    expect(await visible()).toBe(40);
    scroll(30);
    expect(await visible()).toBe(100); // near the top: never over the space above the rows
    scroll(-20);
    expect(await visible()).toBe(100); // pull-to-refresh, iOS bounce
  });

  it('stays as it is during a drag, and after one that ends anywhere but the top', async () => {
    const { result, scroll, touch, visible } = await withBar(100, { revealOnDragToTop: true });
    // Shown in full when the drag starts: nothing to bring back
    result.current.isDragging.set(true);
    await lift(result);
    expect(mockScrollTo).not.toHaveBeenCalled();
    scroll(300);
    result.current.isDragging.set(true);
    scroll(2000);
    scroll(700);
    expect(await visible()).toBe(0);
    const timings = mockTimings.length;
    await lift(result);
    expect(mockTimings).toHaveLength(timings); // at the end of the list it doesn't come back
    expect(await visible()).toBe(0);
    expect(mockScrollTo).not.toHaveBeenCalled(); // the list stays where the drag left it
    touch();
    scroll(650); // a scroll up brings it back, as always
    expect(await visible()).toBe(50);
  });

  it('by default, a drag that ends at the first row leaves it hidden too: a scroll up brings it back', async () => {
    expect(LIST_SCRUBBER_DEFAULTS.topBar.revealOnDragToTop).toBe(false);
    const { result, scroll, visible } = await withBar();
    scroll(300); // hidden: the thumb's track starts at offset 100, the first row
    result.current.isDragging.set(true);
    scroll(100);
    const timings = mockTimings.length;
    await lift(result);
    expect(mockTimings).toHaveLength(timings);
    expect(mockScrollTo).not.toHaveBeenCalled();
    expect(await visible()).toBe(0);
    scroll(40);
    expect(await visible()).toBe(60);
  });

  it('with revealOnDragToTop, a drag that ends at the first row scrolls back to the top, and the bar slides in', async () => {
    const { result, scroll, visible } = await withBar(100, { revealOnDragToTop: true });
    scroll(300); // hidden: the thumb's track starts at offset 100, the first row
    result.current.isDragging.set(true);
    scroll(100);
    mockScrollTo.mockClear();
    await lift(result);
    expect(mockScrollTo).toHaveBeenCalledWith(result.current.listProps.ref, 0, 0, true);
    expect(mockTimings.at(-1)).toMatchObject({ to: 0, duration: 250 }); // the mock's animation ends at once
    expect(await visible()).toBe(100);
    // While it slides in, the scroll back to the top doesn't move it; after, scrolls do again
    scroll(40);
    expect(await visible()).toBe(100);
    await act(async () => mockTimings.at(-1)!.done!());
    scroll(0);
    scroll(60);
    expect(await visible()).toBe(40);
  });

  it('show() slides it back in; shown, it stays', async () => {
    const { result, scroll, visible } = await withBar();
    scroll(300);
    const uiFrame = () => act(() => jest.advanceTimersByTime(20)); // show() runs on the UI thread
    result.current.topBar!.show();
    await uiFrame();
    expect(await visible()).toBe(100);
    const timings = mockTimings.length;
    result.current.topBar!.show();
    await uiFrame();
    expect(mockTimings).toHaveLength(timings);
  });

  it('slides back in over `revealMs`', async () => {
    expect(LIST_SCRUBBER_DEFAULTS.topBar.revealMs).toBe(250);
    const { result, scroll } = await withBar(100, { revealMs: 400, revealOnDragToTop: true });
    scroll(300);
    result.current.isDragging.set(true);
    scroll(100); // the top of the thumb's track
    await lift(result);
    expect(mockTimings.at(-1)).toMatchObject({ to: 0, duration: 400 });
    await act(async () => mockTimings.at(-1)!.done!());
    scroll(500);
    result.current.topBar!.show();
    await act(() => jest.advanceTimersByTime(20));
    expect(mockTimings.at(-1)).toMatchObject({ to: 0, duration: 400 });
  });

  it('the scrubber and the pinned header get it from the spreads', async () => {
    const { result, scroll, visible } = await withBar();
    scroll(60);
    expect(await visible()).toBe(40);
    const { topBar, scrubberProps, pinnedHeaderProps } = result.current;
    expect(scrubberProps.topBar).toBe(topBar);
    expect(pinnedHeaderProps.top!.get()).toBe(topBar!.visibleHeight.get()); // no overlap: right below it
    expect(pinnedHeaderProps.scrollY.get()).toBe(60 + 40); // the rows just below what shows of the bar
  });

  it('topBarProps put it over the top of the list, at least as tall as the bar; no focus handler off the web', async () => {
    const { result } = await withBar(120);
    // minHeight, not height: a bar measured from its content isn't squeezed into its previous height
    expect(result.current.topBarProps.style[0]).toEqual({
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      minHeight: 120,
    });
    expect('onFocus' in result.current.topBarProps).toBe(false);
  });

  it('on the web, focus inside it brings it back (a page can’t tell a screen reader is on)', async () => {
    const os = jest.replaceProperty(Platform, 'OS', 'web');
    try {
      const { result, scroll, visible } = await withBar();
      scroll(300);
      expect(await visible()).toBe(0);
      expect(result.current.topBarProps.onFocus).toBe(result.current.topBar!.show);
      result.current.topBarProps.onFocus!();
      await act(() => jest.advanceTimersByTime(20));
      expect(await visible()).toBe(100);
    } finally {
      os.restore();
    }
  });

  describe('scrolling from code', () => {
    async function measured(options: BarOptions = {}) {
      const bar = await withBar(100, options);
      await act(() => {
        bar.result.current.listProps.onLayout({ nativeEvent: { layout: { height: 600 } } } as never);
        bar.result.current.listProps.onContentSizeChange(390, 2000); // scrolls up to 1,400
      });
      return bar;
    }
    const uiFrame = () => act(() => jest.advanceTimersByTime(20));

    it('brings an offset to just below the bar, where it will be once it has followed the scroll', async () => {
      const { result, scroll, rerender } = await measured();
      await rerender({}); // isFixed is derived: it follows the list's sizes on a render
      expect(result.current.topBar!.isFixed.get()).toBe(false);
      // Down from the top: scrolling 500 hides the bar, so the offset lands at the very top
      result.current.scrollToOffset(500);
      await uiFrame();
      expect(mockScrollTo).toHaveBeenLastCalledWith(expect.anything(), 0, 500, false);
      // Up from 800 with the bar hidden: scrolling up brings it back, so the offset lands 100 lower
      scroll(800);
      result.current.scrollToOffset(500);
      await uiFrame();
      expect(mockScrollTo).toHaveBeenLastCalledWith(expect.anything(), 0, 400, false);
      // Already just below the bar: stays
      scroll(400); // shown in full
      scroll(450); // half hidden: 500 is just below it
      result.current.scrollToOffset(500);
      await uiFrame();
      expect(mockScrollTo).toHaveBeenLastCalledWith(expect.anything(), 0, 450, false);
    });

    it('while the bar slides back in, it ends up in full whichever way the list goes', async () => {
      const { result, scroll } = await measured({ revealOnDragToTop: true });
      scroll(800); // hidden
      result.current.isDragging.set(true);
      scroll(100); // dragged to the top: the bar slides back in when the finger lifts
      await lift(result as Hook);
      result.current.scrollToOffset(1000);
      await uiFrame();
      expect(mockScrollTo).toHaveBeenLastCalledWith(expect.anything(), 0, 900, false);
    });
  });

  // Rows deleted at the end of the list: the content gets shorter, and the list clamps its offset up
  describe('when the list moves by itself', () => {
    type Handlers = {
      onEndDrag: (e: unknown) => void;
      onMomentumBegin: () => void;
      onMomentumEnd: () => void;
    };
    async function atTheEnd() {
      const bar = await withBar();
      const handlers = () => bar.result.current.listProps.onScroll as unknown as Handlers;
      bar.touch();
      bar.scroll(1000);
      handlers().onEndDrag({ velocity: { x: 0, y: 0 } }); // the finger lifts: hidden in full
      return { ...bar, handlers };
    }

    it('a scroll up that no touch explains leaves it as it is, only never over the space above the rows', async () => {
      const { scroll, touch, visible } = await atTheEnd();
      scroll(940);
      scroll(880);
      expect(await visible()).toBe(0);
      scroll(60); // near the top: it shows as much as it must
      expect(await visible()).toBe(40);
      scroll(900); // a scroll down still hides it
      expect(await visible()).toBe(0);
      touch(); // a touch scroll up still brings it back
      scroll(850);
      expect(await visible()).toBe(50);
    });

    it("follows a touch scroll's momentum, and iOS's bounce back after a lift with no velocity", async () => {
      const { scroll, touch, visible, handlers } = await atTheEnd();
      touch();
      handlers().onEndDrag({ velocity: { x: 0, y: -1.5 } }); // momentum follows
      scroll(900);
      expect(await visible()).toBe(100);
      handlers().onMomentumEnd();
      scroll(1000);
      scroll(950);
      expect(await visible()).toBe(0); // over
      touch();
      scroll(1100);
      handlers().onEndDrag({ velocity: { x: 0, y: 0 } });
      handlers().onMomentumBegin(); // the bounce back
      scroll(1000);
      expect(await visible()).toBe(100);
    });

    it("follows the hook's own scrolls, until they get where they're going", async () => {
      const { result, scroll, visible } = await atTheEnd();
      result.current.scrollToOffset(500); // up: lands at 400, the bar shown
      await act(() => jest.advanceTimersByTime(20));
      expect(mockScrollTo).toHaveBeenLastCalledWith(expect.anything(), 0, 400, false);
      scroll(700);
      expect(await visible()).toBe(100);
      scroll(400);
      scroll(1000); // down, as always
      expect(await visible()).toBe(0);
      scroll(950); // there already: this one is the list's own
      expect(await visible()).toBe(0);
    });

    it('on the web it follows every scroll: a wheel or key scroll has no touch events', async () => {
      const os = jest.replaceProperty(Platform, 'OS', 'web');
      const { scroll, visible } = await withBar();
      scroll(1000);
      scroll(940);
      expect(await visible()).toBe(60);
      os.restore();
    });
  });

  describe('hide()', () => {
    const uiFrame = () => act(() => jest.advanceTimersByTime(20)); // hide() runs on the UI thread

    it("slides it out over `revealMs` where rows are under it; meanwhile scrolls don't move it", async () => {
      const { result, scroll, touch, visible } = await withBar(100, { revealMs: 300 });
      touch();
      scroll(500);
      scroll(450);
      expect(await visible()).toBe(50);
      result.current.topBar!.hide();
      await uiFrame();
      expect(mockTimings.at(-1)).toMatchObject({ to: 100, duration: 300 });
      expect(await visible()).toBe(0);
      expect(mockScrollTo).not.toHaveBeenCalled();
      scroll(440);
      expect(await visible()).toBe(0);
      await act(async () => mockTimings.at(-1)!.done!());
      scroll(430);
      expect(await visible()).toBe(10);
    });

    it('near the top, scrolls the list down by what shows; the bar follows', async () => {
      const { result, scroll } = await withBar();
      const measure = (content: number) =>
        act(() => {
          result.current.listProps.onLayout({ nativeEvent: { layout: { height: 600 } } } as never);
          result.current.listProps.onContentSizeChange(390, content);
        });
      await measure(2000);
      scroll(30);
      result.current.topBar!.hide();
      await uiFrame();
      expect(mockScrollTo).toHaveBeenLastCalledWith(result.current.listProps.ref, 0, 100, true);
      await measure(650); // scrolls up to 50: too short to hide the bar, which stays in place
      mockScrollTo.mockClear();
      result.current.topBar!.hide();
      await uiFrame();
      expect(mockScrollTo).not.toHaveBeenCalled();
    });

    it('leaves it when it stays in place or is hidden already', async () => {
      const { result, scroll } = await withBar();
      const content = (height: number) =>
        act(() => result.current.listProps.onContentSizeChange(390, height));
      await content(650); // too short to hide the bar: it stays in place
      scroll(30);
      const timings = mockTimings.length;
      result.current.topBar!.hide();
      await uiFrame();
      await content(12000);
      scroll(1000);
      result.current.topBar!.hide();
      await uiFrame();
      expect(mockTimings).toHaveLength(timings);
      expect(mockScrollTo).not.toHaveBeenCalled();
    });
  });

  // #88: following the scroll there, the bar slid partly out, then snapped back in at the end of every swipe
  describe('on a list too short to hide it (its scroll range is shorter than the bar)', () => {
    type Handlers = { onBeginDrag: () => void; onEndDrag: (e: unknown) => void };
    async function shortList() {
      const bar = await withBar(100);
      const content = (height: number) =>
        act(() => bar.result.current.listProps.onContentSizeChange(390, height));
      await content(660); // scrolls up to 60
      return { ...bar, content };
    }

    it('stays in place: a swipe moves the rows only, with nothing to snap back', async () => {
      const { result, scroll, visible, rerender } = await shortList();
      const handlers = result.current.listProps.onScroll as unknown as Handlers;
      handlers.onBeginDrag();
      scroll(30);
      scroll(60);
      handlers.onEndDrag({ velocity: { x: 0, y: 0 } });
      expect(await visible()).toBe(100);
      expect(mockScrollTo).not.toHaveBeenCalled();
      await rerender({});
      expect(result.current.topBar!.isFixed.get()).toBe(true);
    });

    it('a list that gets that short while the bar is partly hidden brings it back', async () => {
      const { result, scroll, visible, content } = await shortList();
      await content(12000);
      scroll(60);
      expect(await visible()).toBe(40);
      await content(660); // e.g. a search leaves a few rows
      // The hook's reaction to whether the bar stays in place (before the Android repair's, the visibility's
      // and the drag's)
      const reaction = mockReactions.at(-4)!;
      await act(async () => reaction.react(reaction.prepare(), false));
      expect(mockTimings.at(-1)).toMatchObject({ to: 0 }); // nothing hidden: slides back in
      // Only when it starts staying in place, not again while it does
      const slides = mockTimings.length;
      await act(async () => reaction.react(reaction.prepare(), true));
      expect(mockTimings).toHaveLength(slides);
      expect(result.current.topBar!.height).toBe(100);
    });
  });

  describe('onVisibilityChange', () => {
    /** Runs the hook's reaction to how much of the bar is hidden (registered just before the drag's) */
    const settle = (hook: { scroll: (y: number) => void; touch: () => void }, y: number) =>
      act(async () => {
        hook.touch();
        hook.scroll(y);
        const reaction = mockReactions.at(-2)!;
        reaction.react(reaction.prepare(), undefined);
      });

    it('is called on the JS thread when it ends up hidden or shown in full, once each, not part way', async () => {
      const onVisibilityChange = jest.fn();
      const bar = await withBar(100, { onVisibilityChange });
      await settle(bar, 60); // part way
      expect(onVisibilityChange).not.toHaveBeenCalled();
      await settle(bar, 300);
      await settle(bar, 400);
      expect(onVisibilityChange.mock.calls).toEqual([['hidden']]);
      await settle(bar, 350);
      await settle(bar, 200);
      expect(onVisibilityChange.mock.calls).toEqual([['hidden'], ['shown']]);
    });

    it('is optional', async () => {
      const bar = await withBar();
      await expect(settle(bar, 300)).resolves.toBeUndefined();
    });
  });

  describe('snap', () => {
    type Handlers = { onBeginDrag: () => void; onEndDrag: (e: unknown) => void; onMomentumEnd: () => void };
    /** The list scrolls up to 1,400 */
    async function measured(bar: BarOptions & { snap?: boolean } = {}) {
      const hook = await withBar(100, bar);
      await act(() => {
        hook.result.current.listProps.onLayout({ nativeEvent: { layout: { height: 600 } } } as never);
        hook.result.current.listProps.onContentSizeChange(390, 2000);
      });
      const handlers = () => hook.result.current.listProps.onScroll as unknown as Handlers;
      /** A touch scroll through `ys`, ending with `velocity` */
      const swipe = (ys: number[], velocity = 0) => {
        handlers().onBeginDrag();
        ys.forEach(hook.scroll);
        handlers().onEndDrag({ velocity: { x: 0, y: velocity } });
      };
      mockScrollTo.mockClear();
      return { ...hook, handlers, swipe };
    }

    it('is on by default: a bar less than half hidden comes back when the finger lifts', async () => {
      expect(LIST_SCRUBBER_DEFAULTS.topBar.snap).toBe(true);
      const { result, swipe } = await measured();
      swipe([300, 240]); // 40 of it hidden
      expect(mockScrollTo).toHaveBeenCalledWith(result.current.listProps.ref, 0, 200, true);
      mockScrollTo.mockClear();
      swipe([200, 600]); // hidden in full: nothing to settle
      expect(mockScrollTo).not.toHaveBeenCalled();
    });

    it('after momentum, hides a bar half hidden or more, once', async () => {
      const { result, swipe, handlers, scroll } = await measured();
      swipe([300, 270], 1.5); // 70 hidden; momentum follows
      expect(mockScrollTo).not.toHaveBeenCalled();
      handlers().onMomentumEnd();
      expect(mockScrollTo).toHaveBeenCalledWith(result.current.listProps.ref, 0, 300, true);
      scroll(300); // the snap's own scroll ends with momentum on Android: nothing more
      handlers().onMomentumEnd();
      expect(mockScrollTo).toHaveBeenCalledTimes(1);
    });

    // A touch scroll's momentum can end during a thumb drag that caught the list mid-flight: snap waits for
    // the drag, then settles the bar where the drag left the list, without scrolling it
    it('a momentum that ends during a thumb drag: the bar settles when the drag ends', async () => {
      const { result, swipe, handlers, scroll, visible } = await measured();
      swipe([300, 240], 1.5); // 40 hidden; momentum follows
      result.current.isDragging.set(true); // the thumb catches the list
      handlers().onMomentumEnd();
      scroll(900); // the drag's scroll: the bar stays as it was
      expect(await visible()).toBe(60);
      await lift(result);
      expect(mockScrollTo).not.toHaveBeenCalled(); // the list stays where the drag left it
      expect(mockTimings.at(-1)).toMatchObject({ to: 100 }); // scrolled far enough: it slides out
    });

    it('not on the web, where a drag that ends leaves the bar as it was', async () => {
      const os = jest.replaceProperty(Platform, 'OS', 'web');
      const { result, scroll, visible } = await measured();
      scroll(300);
      scroll(240); // 40 hidden
      result.current.isDragging.set(true);
      scroll(900);
      await lift(result);
      expect(mockTimings).toHaveLength(0);
      expect(await visible()).toBe(60);
      os.restore();
    });

    it('near the top, a bar left partly shown by a drag slides back in', async () => {
      const { result, swipe, handlers, scroll } = await measured();
      swipe([300, 240], 1.5);
      result.current.isDragging.set(true);
      handlers().onMomentumEnd();
      scroll(50); // the drag ends near the top: not scrolled far enough to hide it
      await lift(result);
      expect(mockScrollTo).not.toHaveBeenCalled();
      expect(mockTimings.at(-1)).toMatchObject({ to: 0 }); // nothing hidden: it slides in
    });

    // Less than half a bar of rows below it, a swipe up can't scroll far enough to hide it: snapping back
    // would end every swipe up where it started
    describe('at the end of the list', () => {
      /** The list scrolls up to `maxScroll`; the bar is shown in full at `y` */
      async function shownAt(y: number, maxScroll: number) {
        const hook = await measured();
        await act(() => hook.result.current.listProps.onContentSizeChange(390, maxScroll + 600));
        hook.scroll(y); // down from the top, which needs no touch: hidden
        hook.result.current.topBar!.show();
        await act(() => jest.advanceTimersByTime(20));
        await act(async () => mockTimings.at(-1)!.done!());
        expect(await hook.visible()).toBe(100);
        mockScrollTo.mockClear();
        return hook;
      }

      it('a swipe up slides it out in place: the list stays', async () => {
        const { swipe, visible } = await shownAt(1200, 1230);
        const slides = mockTimings.length;
        swipe([1230]); // to the end: 30 hidden, less than half
        expect(mockScrollTo).not.toHaveBeenCalled();
        expect(mockTimings).toHaveLength(slides + 1);
        expect(mockTimings.at(-1)).toMatchObject({ to: 100, duration: 250 });
        expect(await visible()).toBe(0);
      });

      it('a swipe down shows it, as everywhere', async () => {
        const { result, swipe } = await shownAt(1200, 1230);
        swipe([1230], 1.5); // 30 hidden; momentum follows, and another swipe catches it
        swipe([1220]); // 20 hidden: less than when it began
        expect(mockScrollTo).toHaveBeenCalledWith(result.current.listProps.ref, 0, 1200, true);
      });

      it('scrolled less than its height, it shows, as before: sliding out would uncover blank space', async () => {
        const { result, swipe } = await shownAt(60, 150);
        const slides = mockTimings.length;
        swipe([90]); // 30 hidden, 60 short of the end
        expect(mockScrollTo).toHaveBeenCalledWith(result.current.listProps.ref, 0, 60, true);
        expect(mockTimings).toHaveLength(slides);
      });
    });

    it('not after scrolling from code, during a thumb drag, while fixed or sliding in, or when off', async () => {
      const { result, swipe, handlers, scroll } = await measured();
      scroll(300);
      scroll(240); // from code: no touch began
      handlers().onMomentumEnd();
      result.current.isDragging.set(true);
      swipe([300, 240]);
      result.current.isDragging.set(false);
      const content = (height: number) =>
        act(() => result.current.listProps.onContentSizeChange(390, height));
      await content(650); // too short to hide the bar: it stays in place
      swipe([40, 30]);
      await content(2000);
      result.current.topBar!.show();
      await act(() => jest.advanceTimersByTime(20)); // sliding in until its animation ends
      swipe([300, 240]);
      expect(mockScrollTo).not.toHaveBeenCalled();
      const off = await measured({ snap: false });
      off.swipe([300, 240]);
      expect(mockScrollTo).not.toHaveBeenCalled();
    });
  });

  it('without the option: no bar, and nothing reacts to the scroll or a drag for one', async () => {
    const { result } = await renderHook(() => useListScrubber());
    expect(result.current.topBar).toBeUndefined();
    expect('topBar' in result.current.scrubberProps).toBe(false);
    expect('top' in result.current.pinnedHeaderProps).toBe(false);
    expect(result.current.pinnedHeaderProps.scrollY).toBe(result.current.scrollY);
    const timings = mockTimings.length;
    await lift(result as Hook);
    expect(mockTimings).toHaveLength(timings);
  });
});

describe('useListScrubber({ topBar }) with a screen reader', () => {
  let changed: ((on: boolean) => void) | undefined;
  const remove = jest.fn();
  let enabled: jest.SpyInstance;
  beforeEach(() => {
    enabled = jest.spyOn(AccessibilityInfo, 'isScreenReaderEnabled').mockResolvedValue(false);
    enabled.mockClear();
    jest.spyOn(AccessibilityInfo, 'addEventListener').mockImplementation(((_: string, handler: never) => {
      changed = handler;
      return { remove };
    }) as never);
  });
  afterEach(() => jest.restoreAllMocks());

  async function withBar() {
    const hook = await renderHook(() => useListScrubber({ topBar: { height: 100 } }));
    await measure(hook.result.current);
    await act(async () => {}); // the screen reader's state arrives
    const scroll = (y: number) =>
      (hook.result.current.listProps.onScroll as unknown as (e: unknown) => void)({ contentOffset: { y } });
    const visible = async () => {
      await hook.rerender({});
      return hook.result.current.topBar!.visibleHeight.get();
    };
    return { ...hook, scroll, visible };
  }
  const uiFrame = () => act(() => jest.advanceTimersByTime(20));

  it('keeps the bar in place: hidden, its contents would be in the screen reader’s reach, off screen', async () => {
    enabled.mockResolvedValue(true);
    const { scroll, visible } = await withBar();
    await uiFrame();
    scroll(300);
    expect(await visible()).toBe(100);
  });

  it('turned on while the bar is hidden, brings it back; turned off, the bar slides again', async () => {
    const { scroll, visible } = await withBar();
    scroll(300);
    expect(await visible()).toBe(0);
    await act(async () => changed!(true));
    await uiFrame();
    expect(await visible()).toBe(100);
    await act(async () => mockTimings.at(-1)!.done!()); // slid back in
    scroll(600);
    expect(await visible()).toBe(100);
    await act(async () => changed!(false));
    scroll(900);
    expect(await visible()).toBe(0);
  });

  it('stops listening when unmounted, and ignores an answer that comes after', async () => {
    let answer!: (on: boolean) => void;
    enabled.mockReturnValue(new Promise<boolean>((resolve) => (answer = resolve)));
    const { unmount } = await renderHook(() => useListScrubber({ topBar: { height: 100 } }));
    await unmount();
    expect(remove).toHaveBeenCalled();
    await act(async () => answer(true)); // no update on an unmounted component
  });

  it('scrolling from code lands below the bar, which stays in place', async () => {
    enabled.mockResolvedValue(true);
    const { result } = await withBar();
    await uiFrame();
    expect(result.current.topBar!.isFixed.get()).toBe(true);
    await act(() => {
      result.current.listProps.onLayout({ nativeEvent: { layout: { height: 600 } } } as never);
      result.current.listProps.onContentSizeChange(390, 2000);
    });
    result.current.scrollToOffset(500);
    await uiFrame();
    expect(mockScrollTo).toHaveBeenLastCalledWith(expect.anything(), 0, 400, false);
  });

  it("doesn't ask on the web, where a page can't tell", async () => {
    const os = jest.replaceProperty(Platform, 'OS', 'web');
    try {
      await renderHook(() => useListScrubber({ topBar: { height: 100 } }));
      expect(enabled).not.toHaveBeenCalled();
    } finally {
      os.restore();
    }
  });

  it("doesn't ask without a bar", async () => {
    await renderHook(() => useListScrubber());
    expect(enabled).not.toHaveBeenCalled();
  });
});
