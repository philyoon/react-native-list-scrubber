import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type Component,
  type ComponentType,
  type ReactElement,
} from 'react';
import { AccessibilityInfo, Platform, type LayoutChangeEvent, type ViewStyle } from 'react-native';
import {
  Easing,
  scrollTo,
  useAnimatedReaction,
  useAnimatedRef,
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withTiming,
  type AnimatedRef,
  type ScrollEvent,
  type ScrollHandlerProcessed,
  type SharedValue,
} from 'react-native-reanimated';
import { scheduleOnRN, scheduleOnUI } from 'react-native-worklets';
import { LIST_SCRUBBER_DEFAULTS } from './defaults';
import { clamp, scrollBelowBar, slidesOutAtEnd, snapTarget } from './math';
import { useListHeader, type ListHeaderContent } from './ListHeader';
import type { ListScrubberLayout, ListScrubberSection, ListScrubberTopBar } from './types';
import { useLatest } from './useLatest';
import { topBarOverlap, useStableSections, useWarnIfUnmeasured, useWarnIfUnstable } from './validate';

interface BaseOptions {
  /**
   * A bar over the top of the list (a title, a search field…) that slides away as the list scrolls down and
   * comes back on a scroll up. Draw it inside a view that spreads `topBarProps`. The list's spread draws the
   * space it needs at the top, and `scrubberProps` and `pinnedHeaderProps` keep the scrubber and the pinned
   * header below it. During a thumb drag it stays as it was, and after it a scroll up brings it back. With
   * `revealOnDragToTop`, a drag that ends at the top of the list brings it back when the finger lifts, and
   * the list scrolls to the very top with it. It slides in over `revealMs` (default:
   * LIST_SCRUBBER_DEFAULTS.topBar.revealMs). With `snap` (the default), a touch scroll that leaves it partly
   * shown settles it when the scroll ends, shown or hidden, whichever is closer (at the end of the list,
   * where it can't scroll far enough to hide it, a swipe up slides it out in place); not on the web. A scroll
   * up the list makes by itself (its content got shorter) leaves it as it is.
   * `onVisibilityChange` is called on the JS thread when it ends up shown or hidden in full, not while it's
   * part way. `overlap` is how much of its bottom lies over the first row rather than above it (a fade, a
   * curved edge): the space the list leaves for it is `height - overlap`, and it still slides by `height`.
   */
  topBar?: {
    height: number;
    overlap?: number;
    revealMs?: number;
    revealOnDragToTop?: boolean;
    snap?: boolean;
    onVisibilityChange?: (visibility: 'shown' | 'hidden') => void;
  };
  /**
   * A PinnedSectionHeader `height` tall: `pinnedHeaderProps` carry its height and placement. Over a list with
   * section headers of its own (a SectionList's, as `sectionListLayout` gives) it sits over them, and the
   * next one pushes it out; over one without (a flat list's) it takes its own space at the top of the list,
   * and the scrubber stays below it. With hand-made `sections`, say which with `push` (default true: the list
   * has section headers of its own).
   */
  pinnedHeader?: { height: number; push?: boolean };
  /**
   * Your own list header, with a top bar or a pinned header: the list's spread draws it below the space they
   * need. Give it here rather than to the list. Its height goes to listLayout's `listHeaderHeight`.
   */
  ListHeaderComponent?: ListHeaderContent;
  // The list's own handlers, called after the scrubber's (listProps sets these props on the list)
  /**
   * A worklet (runs on the UI thread). Keep its identity stable, e.g. define it outside the component
   * (development builds warn when it changes on every render).
   */
  onScroll?: (event: ScrollEvent) => void;
  onLayout?: (event: LayoutChangeEvent) => void;
  onContentSizeChange?: (width: number, height: number) => void;
}

export type UseListScrubberOptions<S extends readonly ListScrubberSection[] | undefined = undefined> =
  BaseOptions &
    (
      | {
          /**
           * The list's layout, from `listLayout` or `sectionListLayout` (wrap it in useMemo). Its sections
           * ride in `scrubberProps` and `pinnedHeaderProps`, and its `getItemLayout` in `flatListProps` and
           * `sectionListProps`, all placed below a top bar or a pinned header.
           */
          layout: Omit<ListScrubberLayout, 'sections'> & { sections: S };
          sections?: undefined;
        }
      | {
          /**
           * Sections built by hand (ascending offsets, in the list's own coordinates: below anything the
           * list draws at its top). `scrubberProps` and `pinnedHeaderProps` carry them, so the scrubber and a
           * pinned header always read the same ones.
           */
          sections?: S;
          layout?: undefined;
        }
    );

/**
 * State for one list + scrubber pair. Spread `listProps` on the list, `scrubberProps` on the scrubber and,
 * with a pinned header, `pinnedHeaderProps` on it:
 *
 *   const scrubber = useListScrubber(listLayout(rows, { sectionLabel: (row) => …, itemHeight: ROW }));
 *   <Animated.FlatList {...scrubber.listProps} data={rows} renderItem={…} />
 *   <PinnedSectionHeader {...scrubber.pinnedHeaderProps} height={…} />
 *   <ListScrubber {...scrubber.scrubberProps} colors={…} accessibilityLabel="Scroll position" />
 *
 * The list must be an Animated component (Animated.FlatList, Animated.ScrollView, AnimatedLegendList,
 * Animated.createAnimatedComponent(FlashList) …) so the scroll handler runs on the UI thread.
 * The offset comes from scroll events, so it keeps working when the list remounts (e.g. a new `key`).
 * If the list needs its own onScroll / onLayout / onContentSizeChange, pass them in `options`.
 *
 * Without `sections` (e.g. with `labelAt`), `scrubberProps` has none and `pinnedHeaderProps` isn't useful.
 * Returns the props to spread, and `scrollY` and `isDragging` for worklets of your own. The pieces the
 * spreads are made of are in them, for wiring by hand: `listProps.ref` and `.onScroll`, and
 * `scrubberProps.contentHeight` / `.viewportHeight`. All of it is public API.
 * Measuring the list doesn't re-render the component calling this hook.
 *
 * `scrollToSection(index)` and `scrollToOffset(y)` move the list from code, e.g. for a tappable A–Z index
 * or a "jump to today" button.
 */
// `any`: works with any scrollable component. TList comes first: S is inferred from `options`, so TList is
// the only one to write out
export function useListScrubber<
  TList extends Component<any, any> = any,
  S extends readonly ListScrubberSection[] | undefined = undefined,
>(options: UseListScrubberOptions<S> = {}): UseListScrubberResult<S, TList> {
  const { onScroll: userOnScroll, layout, pinnedHeader } = options;
  const barHeight = Math.max(0, options.topBar?.height ?? 0);
  /** The list draws section headers of its own, which a pinned header sits over */
  const ownHeaders = pinnedHeader?.push ?? layout?.sectionHeaders ?? true;
  /** Space a pinned header takes at the top of a list without section headers of its own */
  const pinnedHeight = pinnedHeader && Math.max(0, pinnedHeader.height);
  const pinnedSpace = pinnedHeight !== undefined && !ownHeaders ? pinnedHeight : 0;
  /** How much of the bar's bottom lies over the first row: the list leaves no space for it */
  const overlap = topBarOverlap(barHeight, options.topBar?.overlap);
  /** What the list draws at its top for the top bar and the pinned header */
  const spacerHeight = barHeight - overlap + pinnedSpace;
  const hasLayout = layout !== undefined;
  const given = useStableSections(layout ? layout.sections : options.sections);
  // A layout's sections, placed below the spacer. The first stays at 0: it covers what's above it
  const sections = useMemo(
    () =>
      hasLayout && spacerHeight > 0 && given
        ? (given.map((s, i) => (i === 0 ? s : { ...s, offset: s.offset + spacerHeight })) as unknown as S)
        : given,
    [given, spacerHeight, hasLayout],
  );
  const revealMs = options.topBar?.revealMs ?? LIST_SCRUBBER_DEFAULTS.topBar.revealMs;
  const revealOnDragToTop =
    options.topBar?.revealOnDragToTop ?? LIST_SCRUBBER_DEFAULTS.topBar.revealOnDragToTop;
  // Not on the web: a page has no touch scrolls to settle, and a mouse or key scroll stops where it means to
  const snap =
    barHeight > 0 && Platform.OS !== 'web' && (options.topBar?.snap ?? LIST_SCRUBBER_DEFAULTS.topBar.snap);
  useWarnIfUnstable(userOnScroll);
  const listRef = useAnimatedRef<TList>();
  const scrollY = useSharedValue(0);
  // Shared values, not state: the component calling this hook (and its list) doesn't re-render when the
  // list is measured. ListScrubber mirrors them and re-renders on its own.
  const contentHeight = useSharedValue(0);
  const viewportHeight = useSharedValue(0);
  /** Set by the scrubber while its thumb is dragged */
  const isDragging = useSharedValue(false);
  /** How much of the top bar is hidden (pt) */
  const barHidden = useSharedValue(0);
  /** The top bar slides in or out on its own (show(), hide(), a drag to the top): scrolls don't move it */
  const barSliding = useSharedValue(false);
  // With a screen reader on, the bar stays in place: hidden, its title and search field would still be in the
  // screen reader's reach, off screen. Not on the web, where a page can't tell (React Native Web always says
  // yes): there the app shows the bar when something in it gets focus
  const screenReader = useScreenReaderEnabled(barHeight > 0 && Platform.OS !== 'web');
  const barPinned = useSharedValue(false);
  useEffect(() => {
    barPinned.set(screenReader);
    if (screenReader) scheduleOnUI(revealTopBar, barHidden, barSliding, revealMs);
  }, [screenReader, barPinned, barHidden, barSliding, revealMs]);
  // The bar also stays in place on a list that can't scroll far enough to hide it (its scroll range is
  // shorter than the bar): following the scroll there, it slid partly out and then back in at the end of
  // every swipe. Read where it's needed, from the list's current sizes
  const { barStaysPut, barFixed } = useMemo(() => {
    const staysPut = () => {
      'worklet';
      const range = contentHeight.get() - viewportHeight.get();
      return barPinned.get() || (barHeight > 0 && range < barHeight - 0.5);
    };
    return { barStaysPut: staysPut, barFixed: { get: staysPut } };
  }, [barPinned, barHeight, contentHeight, viewportHeight]);
  // If the list gets that short while the bar is partly hidden (e.g. a search leaves a few rows), the bar
  // slides back in
  useAnimatedReaction(
    barStaysPut,
    (fixed, was) => {
      if (fixed && !was && barHidden.get() > 0 && !barSliding.get()) {
        revealTopBar(barHidden, barSliding, revealMs);
      }
    },
    webDeps([barStaysPut, revealMs]),
  );
  /** A touch scroll is under way (snap): set when the finger starts it, cleared once the bar is settled */
  const touchScrolling = useSharedValue(false);
  /** How much of the bar was hidden when the finger started the touch scroll */
  const hiddenAtTouch = useSharedValue(0);
  /** A finger or the momentum it left moves the list */
  const touchMoving = useSharedValue(false);
  /** The list reported a drag beginning and not yet its end */
  const listDragOpen = useSharedValue(false);
  /** The list reported a momentum beginning and not yet its end */
  const momentumOpen = useSharedValue(false);
  /** Where a scroll the hook started from code (snap, scrollToOffset, hide()) is going; NaN when none is */
  const codeScroll = useSharedValue(NaN);
  // Snap: when a touch scroll ends with the bar partly shown, the list scrolls the rest of the way, so the
  // bar and the rows move together as they did during the scroll. Only after a touch: scrolling from code
  // (scrollToSection, the thumb) already lands where it means to. The end is the finger lifting without
  // momentum (zero velocity: iOS sends no momentum events then), or momentum ending
  const settle = () => {
    'worklet';
    if (!touchScrolling.get()) return;
    touchScrolling.set(false);
    if (barStaysPut() || barSliding.get() || isDragging.get()) return;
    const maxScroll = Math.max(0, contentHeight.get() - viewportHeight.get());
    const hidden = barHidden.get();
    const y = scrollY.get();
    // At the end of the list a swipe up can't scroll far enough to hide the bar: it slides out in place
    if (slidesOutAtEnd(barHeight, hidden, y, maxScroll, hiddenAtTouch.get())) {
      const bar = { height: barHeight, hidden: barHidden, fixed: barFixed, revealing: barSliding };
      hideTopBar(listRef, codeScroll, scrollY, contentHeight, viewportHeight, bar, revealMs);
      return;
    }
    const to = snapTarget(barHeight, hidden, y, maxScroll);
    if (to !== undefined) scrollListTo(listRef, codeScroll, y, to, true);
  };
  const onScroll = useAnimatedScrollHandler(
    {
      onScroll: (e) => {
        const y = e.contentOffset.y;
        // The top bar follows the scroll by as much as it moves, up or down, within its height, and shows at
        // the very top. Pull-to-refresh and iOS's bounce (negative offsets) don't move it. During a drag it
        // stays as it was (big jumps would show and hide it); while it slides back in,
        // the drag's last scroll mustn't stop it.
        // A scroll up that no finger, momentum or scroll of the hook's own explains is the list moving by
        // itself: its content got shorter (rows deleted at the end) or its viewport taller, and it clamped
        // its offset. The bar stays as it is then, only never over the space above the rows. Not on the web,
        // where a wheel or key scroll comes with no touch events
        if (barHeight > 0 && !barStaysPut() && !isDragging.get() && !barSliding.get()) {
          const now = Math.max(0, y);
          const delta = now - Math.max(0, scrollY.get());
          const byItself =
            delta < 0 && Platform.OS !== 'web' && !touchMoving.get() && isNaN(codeScroll.get());
          barHidden.set(clamp(barHidden.get() + (byItself ? 0 : delta), 0, Math.min(barHeight, now)));
        }
        if (Math.abs(y - codeScroll.get()) < 1) codeScroll.set(NaN);
        scrollY.set(y);
        userOnScroll?.(e);
      },
      onBeginDrag: () => {
        listDragOpen.set(true);
        touchMoving.set(true);
        codeScroll.set(NaN);
        hiddenAtTouch.set(barHidden.get());
        if (snap) touchScrolling.set(true);
      },
      onEndDrag: (e) => {
        listDragOpen.set(false);
        if (e.velocity?.y) return;
        touchMoving.set(false);
        settle();
      },
      // iOS bounces back from an overscroll as momentum, even after a lift with no velocity
      onMomentumBegin: () => {
        momentumOpen.set(true);
        touchMoving.set(true);
      },
      onMomentumEnd: () => {
        momentumOpen.set(false);
        touchMoving.set(false);
        settle();
      },
    },
    webDeps([userOnScroll, barHeight, snap, barFixed, revealMs]),
  );
  // Android: a list still coasting can take the thumb's touch to stop its fling, and the thumb's drag then
  // cancels that touch. React Native's ScrollView sends no drag end or momentum end for a cancelled touch
  // (and when the touch reaches it without its intercepting, not even a drag begin; the touch still stops
  // the fling's momentum end), so its JS side still counts the stopped fling as moving and takes every tap on
  // a row for itself, until a finger scroll ends. An animated scroll sends a real momentum begin and end, so
  // once the drag is over with a list drag or momentum left open, the list moves 1 pt off and animates back
  // (a momentum still running then just ends twice). The cause is React Native's: ReactScrollView handled
  // only ACTION_UP until 0.89 (react-native#59286), so this runs only below it; remove it once the lowest
  // supported React Native is 0.89
  const nudgeAfterDrag = Platform.OS === 'android' && !scrollViewEndsCancelledDrag();
  useAnimatedReaction(
    () => isDragging.get(),
    (dragging, was) => {
      if (!was || dragging || !nudgeAfterDrag) return;
      if (!listDragOpen.get() && !momentumOpen.get()) return;
      listDragOpen.set(false);
      momentumOpen.set(false);
      touchScrolling.set(false); // not a touch scroll: snap after the drag is the reaction above's
      const y = scrollY.get();
      const maxScroll = contentHeight.get() - viewportHeight.get();
      const off = y >= 1 ? y - 1 : y + 1;
      if (off > maxScroll) return; // a list that can't scroll 1 pt has no fling to have stopped
      scrollTo(listRef, 0, off, false);
      scrollListTo(listRef, codeScroll, off, y, true);
    },
  );
  // onVisibilityChange: called when the bar ends up shown or hidden in full; it starts shown
  const onVisibilityChange = useLatest(options.topBar?.onVisibilityChange ?? ignore);
  const lastVisibility = useSharedValue<'shown' | 'hidden'>('shown');
  useAnimatedReaction(
    () => {
      const hidden = barHidden.get();
      return hidden < 0.5 ? 'shown' : hidden > barHeight - 0.5 ? 'hidden' : undefined;
    },
    (visibility) => {
      if (visibility === undefined || visibility === lastVisibility.get()) return;
      lastVisibility.set(visibility);
      scheduleOnRN(onVisibilityChange, visibility);
    },
    webDeps([barHeight]),
  );
  // With revealOnDragToTop: a drag that ended at the top of the thumb's track is at the first row, below
  // the space the hidden bar left; when the finger lifts, the list scrolls back to the very top and the bar
  // slides in with it. Otherwise, and anywhere else, the bar stays as the drag left it, as after any scroll
  // down: a scroll up brings it back.
  // With snap, a bar the drag left partly shown settles: a touch scroll's momentum can end while the thumb
  // holds the list, and snap waits for the drag. The list stays where the drag left it: the bar slides out
  // if the list is scrolled far enough for it to hide (that only uncovers rows), else back in
  useAnimatedReaction(
    () => isDragging.get(),
    (dragging, was) => {
      if (!was || dragging || barHeight <= 0) return;
      const hidden = barHidden.get();
      if (revealOnDragToTop && hidden > 0 && scrollY.get() <= hidden + 0.5) {
        scrollListTo(listRef, codeScroll, scrollY.get(), 0, true);
        revealTopBar(barHidden, barSliding, revealMs);
        return;
      }
      if (!snap || hidden < 0.5 || hidden > barHeight - 0.5 || barStaysPut() || barSliding.get()) return;
      if (scrollY.get() >= barHeight) {
        const bar = { height: barHeight, hidden: barHidden, fixed: barFixed, revealing: barSliding };
        hideTopBar(listRef, codeScroll, scrollY, contentHeight, viewportHeight, bar, revealMs);
      } else revealTopBar(barHidden, barSliding, revealMs);
    },
    webDeps([barHeight, revealMs, revealOnDragToTop, snap, barStaysPut, barFixed]),
  );
  const barVisible = useDerivedValue(() => barHeight - barHidden.get());
  // Where the rows come out from under the bar's solid part: its bottom edge, less the `overlap` that lies
  // over the rows. A pinned header sits there, the overlap over its top as over the first row's
  const rowsTop = useDerivedValue(() => Math.max(0, barVisible.get() - overlap));
  const isFixed = useDerivedValue(barStaysPut);
  const topBarStyle = useAnimatedStyle(() => ({ transform: [{ translateY: -barHidden.get() }] }));
  const topBar = useMemo(
    () =>
      barHeight > 0
        ? {
            height: barHeight,
            overlap,
            visibleHeight: barVisible,
            isFixed,
            show: () => scheduleOnUI(revealTopBar, barHidden, barSliding, revealMs),
            hide: () => {
              const bar = { height: barHeight, hidden: barHidden, fixed: barFixed, revealing: barSliding };
              scheduleOnUI(
                hideTopBar,
                listRef,
                codeScroll,
                scrollY,
                contentHeight,
                viewportHeight,
                bar,
                revealMs,
              );
            },
          }
        : undefined,
    [
      barHeight,
      overlap,
      barVisible,
      isFixed,
      barFixed,
      barHidden,
      barSliding,
      revealMs,
      listRef,
      codeScroll,
      scrollY,
      contentHeight,
      viewportHeight,
    ],
  );
  /**
   * What a pinned header below the top bar names: the rows just below the bar's visible part or, over a list
   * without section headers of its own, the rows just below the pinned header itself
   */
  const pinnedScrollY = useDerivedValue(() => scrollY.get() + rowsTop.get() + pinnedSpace);
  // Stable identities: the list and the scrubber get the same props on every render.
  // Which of the list's handlers have run, for the development warning below
  const measured = useRef({ onLayout: false, onContentSizeChange: false });
  // Each handler measures one size; the warning needs to know which, to skip sizes a scrubber doesn't use
  const measuredSizes = useMemo(
    () => ({ onLayout: viewportHeight, onContentSizeChange: contentHeight }),
    [viewportHeight, contentHeight],
  );
  useWarnIfUnmeasured(listRef, measured, measuredSizes);
  const onContentSizeChange = useLatest((width: number, height: number) => {
    measured.current.onContentSizeChange = true;
    contentHeight.set(height);
    options.onContentSizeChange?.(width, height);
  });
  const onLayout = useLatest((e: LayoutChangeEvent) => {
    measured.current.onLayout = true;
    viewportHeight.set(e.nativeEvent.layout.height);
    options.onLayout?.(e);
  });
  const listProps = useMemo(
    () => ({
      ref: listRef,
      onScroll,
      scrollEventThrottle: 16,
      showsVerticalScrollIndicator: false,
      onContentSizeChange,
      onLayout,
    }),
    [listRef, onScroll, onContentSizeChange, onLayout],
  );
  // The layout's rows, placed below the spacer. Stable: a layout rebuilt on a render doesn't re-render the
  // list
  const getItemLayout = useLatest((data: unknown, index: number): ItemLayout => {
    const row = layout!.getItemLayout(data, index);
    return spacerHeight > 0 ? { ...row, offset: row.offset + spacerHeight } : row;
  });
  const { ListHeader, header } = useListHeader(spacerHeight, options.ListHeaderComponent);
  const hasHeader = spacerHeight > 0 || options.ListHeaderComponent !== undefined;
  // One spread per list, each with only the props that list documents
  const flatListProps = useMemo(
    () => ({
      ...listProps,
      ...(hasLayout && { getItemLayout }),
      ...(hasHeader && { ListHeaderComponent: header }),
    }),
    [listProps, hasLayout, getItemLayout, hasHeader, header],
  );
  const headerListProps = useMemo(
    () => ({ ...listProps, ...(hasHeader && { ListHeaderComponent: header }) }),
    [listProps, hasHeader, header],
  );
  const insets = useMemo(() => (pinnedSpace > 0 ? { top: pinnedSpace } : undefined), [pinnedSpace]);
  // With sections, they ride along (typed only then, so `labelAt` users can still spread scrubberProps)
  const scrubberProps = useMemo(
    () =>
      ({
        listRef,
        scrollY,
        contentHeight,
        viewportHeight,
        isDragging,
        ...(topBar && { topBar }),
        ...(insets && { insets }),
        ...(sections && { sections }),
      }) as ScrubberProps<TList, S>,
    [listRef, scrollY, contentHeight, viewportHeight, isDragging, topBar, insets, sections],
  );
  const pinnedHeaderProps = useMemo(
    () => ({
      scrollY: topBar || pinnedSpace > 0 ? pinnedScrollY : scrollY,
      sections: sections ?? NO_SECTIONS,
      ...(topBar && { top: rowsTop }),
      ...(pinnedHeight !== undefined && { height: pinnedHeight, push: ownHeaders }),
    }),
    [scrollY, pinnedScrollY, pinnedSpace, topBar, rowsTop, sections, pinnedHeight, ownHeaders],
  );
  // At least the bar's height, not exactly: a bar measured from its own content then lays out at its natural
  // size on the first pass, instead of squeezed into the height it had before (0 on the first render), which
  // on Android shrinks text and horizontal scroll views and takes several measurements to settle
  const topBarLayout = useMemo((): ViewStyle => ({ ...TOP_BAR, minHeight: barHeight }), [barHeight]);
  const showTopBar = topBar?.show;
  const topBarProps = useMemo(
    () => ({
      style: [topBarLayout, topBarStyle] as [ViewStyle, typeof topBarStyle],
      // On the web the bar keeps sliding with a screen reader on (a page can't tell), so it comes back when
      // something in it gets focus, e.g. tabbing to its search field. Focus events bubble there
      ...(Platform.OS === 'web' && showTopBar && { onFocus: showTopBar }),
    }),
    [topBarLayout, topBarStyle, showTopBar],
  );
  const scrollToOffset = useLatest((offset: number, { animated = false }: ScrollOptions = {}) => {
    const bar = { height: barHeight, hidden: barHidden, fixed: barFixed, revealing: barSliding };
    const to = offset - pinnedSpace; // the pinned header covers the top below the bar for good
    const list = { ref: listRef, codeScroll };
    scheduleOnUI(scrollToVisible, list, scrollY, contentHeight, viewportHeight, bar, to, animated);
  });
  const scrollToSection = useLatest((index: number, scrollOptions?: ScrollOptions) => {
    const section = sections?.[index];
    if (section) scrollToOffset(section.offset, scrollOptions);
    else if (__DEV__) {
      console.warn(
        `react-native-list-scrubber: scrollToSection(${index}) has no section to go to: ` +
          `there are ${sections?.length ?? 0} (pass \`sections\` to useListScrubber).`,
      );
    }
  });
  return {
    scrollY,
    isDragging,
    topBar,
    topBarProps,
    listProps,
    flatListProps,
    sectionListProps: flatListProps,
    flashListProps: headerListProps,
    legendListProps: headerListProps,
    scrollViewProps: listProps,
    ListHeader,
    spacerHeight,
    scrubberProps,
    pinnedHeaderProps,
    scrollToSection,
    scrollToOffset,
  };
}

/**
 * Scrolls the list from code, from `from` to `to`, marking the scroll as the hook's own in `codeScroll` until
 * it gets there: the top bar follows it as it follows a touch scroll. Defined first: a worklet captures the
 * worklets it calls when it's defined
 */
function scrollListTo(
  listRef: AnimatedRef<any>,
  codeScroll: SharedValue<number>,
  from: number,
  to: number,
  animated: boolean,
) {
  'worklet';
  // Already there, no scroll event comes to clear it
  codeScroll.set(Math.abs(to - from) < 1 ? NaN : to);
  scrollTo(listRef, 0, to, animated);
}

/**
 * Scrolls so content offset `offset` comes to the top of the list's visible part, below a top bar where it
 * will be once it has followed the scroll; within the list's range, read on the UI thread where the sizes and
 * the bar are current
 */
function scrollToVisible(
  list: { ref: AnimatedRef<any>; codeScroll: SharedValue<number> },
  scrollY: SharedValue<number>,
  contentHeight: SharedValue<number>,
  viewportHeight: SharedValue<number>,
  bar: {
    height: number;
    hidden: SharedValue<number>;
    fixed: { get(): boolean };
    revealing: SharedValue<boolean>;
  },
  offset: number,
  animated: boolean,
) {
  'worklet';
  const maxScroll = Math.max(0, contentHeight.get() - viewportHeight.get());
  // While it slides back in, the bar ignores scrolling and ends up in full
  const revealing = bar.revealing.get();
  const state = {
    height: bar.height,
    hidden: revealing ? 0 : bar.hidden.get(),
    fixed: revealing || bar.fixed.get(),
  };
  const y = scrollY.get();
  scrollListTo(list.ref, list.codeScroll, y, scrollBelowBar(offset, y, state, maxScroll).scroll, animated);
}

/**
 * Whether a screen reader (VoiceOver, TalkBack) is on, followed as it changes; false while `watch` is false
 */
function useScreenReaderEnabled(watch: boolean): boolean {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    if (!watch) return;
    let current = true;
    AccessibilityInfo.isScreenReaderEnabled().then((on) => current && setEnabled(on));
    const subscription = AccessibilityInfo.addEventListener('screenReaderChanged', setEnabled);
    return () => {
      current = false;
      subscription.remove();
    };
  }, [watch]);
  return watch && enabled;
}

/** Slides the top bar fully back in, over `durationMs` */
function revealTopBar(hidden: SharedValue<number>, revealing: SharedValue<boolean>, durationMs: number) {
  'worklet';
  if (hidden.get() <= 0) return;
  revealing.set(true);
  hidden.set(
    withTiming(0, { duration: durationMs, easing: Easing.out(Easing.cubic) }, () => {
      revealing.set(false);
    }),
  );
}

/**
 * Hides the top bar (hide()): it slides out over `durationMs` where there are rows under it. Near the top of
 * the list, where it covers the space above the rows, the list scrolls down by what shows instead, as far as
 * it can, and the bar follows. With a screen reader on it stays in place.
 */
function hideTopBar(
  listRef: AnimatedRef<any>,
  codeScroll: SharedValue<number>,
  scrollY: SharedValue<number>,
  contentHeight: SharedValue<number>,
  viewportHeight: SharedValue<number>,
  bar: {
    height: number;
    hidden: SharedValue<number>;
    fixed: { get(): boolean };
    revealing: SharedValue<boolean>;
  },
  durationMs: number,
) {
  'worklet';
  const { height, hidden, fixed, revealing } = bar;
  const shows = height - hidden.get();
  if (fixed.get() || shows < 0.5) return;
  const y = Math.max(0, scrollY.get());
  if (y < height) {
    const to = Math.min(y + shows, Math.max(0, contentHeight.get() - viewportHeight.get()));
    scrollListTo(listRef, codeScroll, y, to, true);
    return;
  }
  revealing.set(true);
  hidden.set(
    withTiming(height, { duration: durationMs, easing: Easing.out(Easing.cubic) }, () => {
      revealing.set(false);
    }),
  );
}

function ignore() {}

/** Whether React Native's Android ScrollView ends a drag whose touch is cancelled: 0.89 and later */
function scrollViewEndsCancelledDrag() {
  const version = Platform.constants?.reactNativeVersion;
  return version != null && (version.major > 0 || version.minor >= 89);
}

/**
 * A worklet hook's dependency array, on the web only: there, without Reanimated's Babel plugin, it's what
 * updates the worklet. On iOS and Android the plugin does that, and Reanimated warns about any array it gets
 */
function webDeps<T extends unknown[]>(deps: T): T | undefined {
  return Platform.OS === 'web' ? deps : undefined;
}

/** Where the top bar sits: over the top of the list, as wide as it */
const TOP_BAR: ViewStyle = { position: 'absolute', top: 0, left: 0, right: 0 };

/** One row's place in the list, as FlatList's and SectionList's `getItemLayout` give it */
interface ItemLayout {
  length: number;
  offset: number;
  index: number;
}

interface ScrollOptions {
  /** Animate the scroll (default false: a long animated scroll shows blank rows until it settles) */
  animated?: boolean;
}

const NO_SECTIONS: readonly ListScrubberSection[] = [];

interface ListProps<TList extends Component<any, any>> {
  ref: AnimatedRef<TList>;
  onScroll: ScrollHandlerProcessed<Record<string, unknown>>;
  scrollEventThrottle: number;
  showsVerticalScrollIndicator: boolean;
  onContentSizeChange: (width: number, height: number) => void;
  onLayout: (event: LayoutChangeEvent) => void;
}

interface HeaderListProps<TList extends Component<any, any>> extends ListProps<TList> {
  /**
   * With a top bar, a pinned header that takes its own space, or your own `ListHeaderComponent`: an element
   * of `ListHeader`, new when the spacer's height changes, so the list draws it in the same commit
   */
  ListHeaderComponent?: ReactElement;
}

interface VirtualizedListProps<TList extends Component<any, any>> extends HeaderListProps<TList> {
  /** With a `layout` */
  getItemLayout?: (data: unknown, index: number) => ItemLayout;
}

type ScrubberProps<TList extends Component<any, any>, S> = {
  listRef: AnimatedRef<TList>;
  scrollY: SharedValue<number>;
  contentHeight: SharedValue<number>;
  viewportHeight: SharedValue<number>;
  isDragging: SharedValue<boolean>;
  topBar?: ListScrubberTopBar;
  /** With a pinned header that takes its own space: the scrubber stays below it */
  insets?: { top: number };
} & (S extends readonly ListScrubberSection[] ? { sections: S } : unknown);

/**
 * What `useListScrubber` returns. `S` is the type of the `sections` passed to it (`undefined` without),
 * e.g. `UseListScrubberResult<readonly ListScrubberSection[]>` for a component that takes the hook's
 * result as a prop. `TList` is the list component's type.
 */
export interface UseListScrubberResult<
  S extends readonly ListScrubberSection[] | undefined = undefined,
  TList extends Component<any, any> = any,
> {
  /** Scroll offset, updated on the UI thread */
  scrollY: SharedValue<number>;
  /** True while the scrubber's thumb is dragged, set on the UI thread: read it from worklets */
  isDragging: SharedValue<boolean>;
  /**
   * With the `topBar` option: the bar's height, `visibleHeight` (how much of it is on screen), `isFixed`
   * (it stays in place, with a screen reader on), `show()`, which slides it back in, and `hide()`, which
   * slides it out (near the top of the list, the list scrolls down instead, and the bar follows)
   */
  topBar: (ListScrubberTopBar & { show: () => void; hide: () => void }) | undefined;
  /**
   * Spread on an Animated.View that holds the top bar: its `style` puts it over the top of the list, as tall
   * as the bar, sliding with the scroll, and on the web its `onFocus` brings the bar back when something in
   * it gets focus. Draw the bar inside it. Without the `topBar` option it isn't needed.
   */
  topBarProps: {
    style: [ViewStyle, ReturnType<typeof useAnimatedStyle<ViewStyle>>];
    onFocus?: () => void;
  };
  /**
   * Spread on a scrollable component the hook has no spread of its own for: only the props every scrollable
   * component takes (ScrollView's)
   */
  listProps: ListProps<TList>;
  /** Spread on an Animated.FlatList: `listProps`, the layout's `getItemLayout` and the list header */
  flatListProps: VirtualizedListProps<TList>;
  /** Spread on an animated SectionList: the same as `flatListProps` */
  sectionListProps: VirtualizedListProps<TList>;
  /** Spread on an animated FlashList: `listProps` and the list header */
  flashListProps: HeaderListProps<TList>;
  /** Spread on an AnimatedLegendList: `listProps` and the list header */
  legendListProps: HeaderListProps<TList>;
  /**
   * Spread on an Animated.ScrollView: `listProps`. A ScrollView has no ListHeaderComponent: with a top bar, a
   * pinned header or your own list header, put `<scrubber.ListHeader />` first in it
   */
  scrollViewProps: ListProps<TList>;
  /**
   * The list's header, which the spreads give the list: the space a top bar or a pinned header needs at the
   * top, then your own `ListHeaderComponent`. Render it yourself only in a ScrollView
   */
  ListHeader: ComponentType;
  /** How much space the top bar and the pinned header need at the top of the list (pt), e.g. for a
   * RefreshControl's `progressViewOffset` */
  spacerHeight: number;
  /** Spread on ListScrubber (with `sections` when the hook was given them) */
  scrubberProps: ScrubberProps<TList, S>;
  /**
   * Spread on PinnedSectionHeader: the hook's `sections` and the scroll position, and with a top bar the
   * header's `top` below it (and a `scrollY` naming the rows there)
   */
  pinnedHeaderProps: {
    scrollY: SharedValue<number>;
    sections: readonly ListScrubberSection[];
    top?: SharedValue<number>;
    /** With the `pinnedHeader` option */
    height?: number;
    /** With the `pinnedHeader` option */
    push?: boolean;
  };
  /** Scroll so `sections[index]` (the hook's sections) starts at the top of the list, below a top bar */
  scrollToSection: (index: number, options?: { animated?: boolean }) => void;
  /**
   * Scroll so a content offset is at the top of the list, clamped to its range. With a top bar, just below
   * the bar's visible part, where it will be once it has followed the scroll
   */
  scrollToOffset: (offset: number, options?: { animated?: boolean }) => void;
}
