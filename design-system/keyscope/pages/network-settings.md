# Network Settings Override

This page inherits `../MASTER.md`. The rules below only refine the global system for proxy configuration.

## Information hierarchy

1. Show the active route first: `Direct`, `HTTP`, or `SOCKS5`, plus an explicit enabled/disabled status label.
2. Use a three-option segmented control for route selection. `Direct` progressively hides proxy endpoint and authentication fields while preserving the saved configuration in a disabled state.
3. Group `host` and `port` together; group optional `username` and `password` under an “Authentication” subheading.
4. Never render a saved username, password, or full proxy URL. A saved secret is represented only by “Authentication saved”.
5. Keep “Save settings” as the single primary action. Put “Remove proxy configuration” in a separated danger area.

## Form behavior

- Every input has a persistent visible label and helper/error text.
- Validate on blur and on submit. Move focus to the first invalid field.
- Saving and deleting expose busy, success, and error feedback through the existing live toast region.
- A blank password preserves the saved authentication. A dedicated checkbox/action clears it.
- Disable dependent fields and destructive actions while a request is running.

## Responsive layout

- Desktop: endpoint fields use a `minmax(0, 1fr) 140px` grid; authentication uses two equal columns.
- At 768px and below, collapse all field groups to one column.
- Inputs and buttons remain at least 44px high, with no horizontal scrolling at 375px.

## Visual language

- Reuse the existing dark surfaces, green accent, Lucide line icons, focus ring, and 4/8px spacing rhythm.
- Protocol state must use icon + text, never color alone.
- Do not add decorative animation; use the existing 180–220ms state transitions and reduced-motion behavior.
