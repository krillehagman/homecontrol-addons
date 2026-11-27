# Home Control add-ons for Home Assistant

A Home Assistant add-on repository.

## Home Control reliability recorder

Records which devices drop offline and shows a reliability report in the Home Assistant sidebar. It only reads:
it never changes a device, an entity or an automation. See [DOCS.md](homecontrol/DOCS.md).

It runs on Home Assistant OS or Supervised, on aarch64 or amd64.

### Install

1. In Home Assistant, go to **Settings › Apps › App store**, open the **⋮** menu, choose **Repositories**, and add
   `https://github.com/krillehagman/homecontrol-addons`.
2. Find **Home Control reliability recorder**, install it and start it.
3. Turn on **Show in sidebar** and open **Home Control reliability**.

This repository is published from the Home Control project; changes are made there, not here.
