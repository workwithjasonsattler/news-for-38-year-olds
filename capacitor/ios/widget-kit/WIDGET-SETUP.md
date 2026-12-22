# SOURCE! widget: Xcode setup (about 15 minutes)

The widget fetches the public Top Stories list itself, so it needs no App Group, no
sign-in and no changes to the app target. The app already registers the `source://`
link scheme (Info.plist) and handles it (source.js).

## Test the app side first (no widget needed)
With the app running in the simulator, in Terminal:

    xcrun simctl openurl booted "source://read?top=1"
    xcrun simctl openurl booted "source://story?id=13"

The first should land on Read at the top. The second opens a story page (use any
real story id; /api/widget/top shows some).

## Add the widget target
1. Open `capacitor/ios/App/App.xcodeproj` in Xcode (`npx cap open ios`).
2. File > New > Target > iOS > **Widget Extension**. Next.
3. Product Name: `SourceWidget`. **Untick** Include Live Activity, Include Control,
   and Include Configuration App Intent. Finish.
4. If Xcode asks to activate the scheme, choose **Cancel** (keep the App scheme).
5. In the left sidebar delete the files Xcode generated inside the SourceWidget group
   (choose Move to Trash): the widget Swift file(s), any AppIntent file, any Control file.
   Keep `Assets.xcassets` and `Info.plist`.
6. Drag `capacitor/ios/widget-kit/SourceWidget.swift` into the SourceWidget group.
   Tick the **SourceWidget** target, not App. Choose Copy items if needed.
7. Click the SourceWidget target > General > **Minimum Deployments: iOS 16.0**.
   (The app itself stays on 15.0.)
8. Signing & Capabilities > pick your Team for the SourceWidget target.
9. Select the **App** scheme and press Play.

## See it
Simulator home screen: press and hold on empty space > **+** (top left) > search
"SOURCE" > pick a size > Add Widget. Lock Screen: press and hold the lock screen >
Customize > add the rectangular or inline widget.

Tapping a row on the medium widget should open that story in the app. Tapping the
small or Lock Screen widget should open Read.

## Not in this version
- The circular Lock Screen count and the "You are caught up" state need the app to
  tell the widget when it was last opened (an App Group plus a small native plugin).
  The server side is ready: GET /api/widget/count?since=<ms>.
- Pictures show only for stories that have one; others show the outlet's initials.

## Dec 20 rebuild (spec v7): Large only
SourceWidget.swift was rewritten from scratch. It offers ONE widget (kind
`SourceTopStoriesLarge`, family Large) with three stories, the first one taller.
Medium, Small and Extra large are gone until Large is seen on a real iPhone.
To install it: delete the old SourceWidget.swift from the widget group (Move to
Trash), drag this one in from capacitor/ios/widget-kit/, tick only the widget
extension, choose Don't Create on the bridging header prompt, Play, then remove
the old widget from the simulator home screen and add the new one.

## Dec 21: three sizes, white/ink background
One widget (kind `SourceTopStories`), families Small, Medium and Large. The lead story leads at every size.
Large: lead story up to 6 lines (5 on shorter phones) plus two compact stories. Medium: the lead story only.
Small: the lead headline as large as it fits, with Updated time. Background is white in light mode and ink in dark mode.
The old kinds (`SourceTopStoriesLarge`) are gone: remove the old widget from the home screen and add this one.

## Dec 22: Extra Large portrait (iPhone, iOS 27) and sample photos
- The iPhone full-page size is the new family `systemExtraLargePortrait` (iOS 27 SDK), not `systemExtraLarge`
  (that one is iPad landscape and was removed from this widget).
- It is behind a build flag so the widget still builds in Xcode 26. To turn it on in Xcode 27:
  widget extension target, Build Settings, "Other Swift Flags", add `-DSOURCE_XL_PORTRAIT`.
- Layout (version 1 as chosen): the lead (up to 4 lines at 20 pt, 92 pt picture) plus four stories (up to 2 lines at 16 pt, 60 pt pictures).
- The gallery's sample fallback uses public-domain NASA photos from Wikimedia Commons (fetched when the gallery
  opens; ink tiles if offline). The gallery still shows the real top stories first when the server answers.
