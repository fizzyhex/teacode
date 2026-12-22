//! The home view as a page: how far it is scrolled, and what there is below its hero
//! (home_stage.rs lays both out). It is no scroll container of GPUI's, since its parts move at
//! speeds of their own; scroll.rs and the scrollbar drive it like any other.

use std::cell::Cell;
use std::rc::Rc;

use gpui::{point, px, AnyElement, App, Bounds, Pixels, Point, Window};

use crate::scroll::ScrollTarget;
use crate::widgets::Scrollable;

/// The page's scroll position; shared.
#[derive(Clone, Default)]
pub(super) struct Page(Rc<State>);

#[derive(Default)]
struct State {
    /// How far down it is, and how far it can go.
    at: Cell<f32>,
    most: Cell<f32>,
    view: Cell<Bounds<Pixels>>,
}

impl Page {
    pub fn at(&self) -> f32 {
        self.0.at.get()
    }

    pub fn set_at(&self, at: f32) {
        self.0.at.set(at.clamp(0.0, self.0.most.get()));
    }

    /// Back at the top, at once.
    pub fn reset(&self) {
        self.0.at.set(0.0);
    }

    /// The pane it is seen through and the height of what is below the hero, as of this frame.
    pub fn lay(&self, view: Bounds<Pixels>, below: f32) {
        self.0.view.set(view);
        self.0.most.set(below.max(0.0));
        self.set_at(self.at());
    }
}

impl Scrollable for Page {
    fn offset(&self) -> Point<Pixels> {
        point(px(0.0), px(-self.at()))
    }
    fn max_offset(&self) -> Point<Pixels> {
        point(px(0.0), px(self.0.most.get()))
    }
    fn set_offset(&self, offset: Point<Pixels>) {
        self.set_at(-f32::from(offset.y));
    }
    fn bounds(&self) -> Bounds<Pixels> {
        self.0.view.get()
    }
}

impl ScrollTarget for Page {
    fn offset_y(&self) -> Pixels {
        px(-self.at())
    }
    fn max_y(&self) -> Pixels {
        px(self.0.most.get())
    }
    fn set_y(&self, y: Pixels) {
        self.set_at(-f32::from(y));
    }
    fn viewport(&self) -> Bounds<Pixels> {
        self.0.view.get()
    }
}

/// What the stage knows when it draws what is below the hero. All of it in logical pixels.
#[derive(Clone, Copy, Debug)]
pub(super) struct BelowView {
    pub pane_w: f32,
    pub pane_h: f32,
    /// How far the page is scrolled, as drawn.
    pub at: f32,
    /// Free room between the composer and the pane's bottom edge with the page at its top.
    pub room: f32,
}

/// What comes below the hero.
pub(super) trait Below {
    fn height(&self, pane_w: f32) -> f32;
    /// An element as big as the pane, which it is clipped to.
    fn draw(self: Box<Self>, view: BelowView, window: &mut Window, cx: &mut App) -> AnyElement;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn it_stays_within_what_there_is() {
        let page = Page::default();
        page.set_at(50.0);
        assert_eq!(page.at(), 0.0, "nothing below: nowhere to go");
        page.lay(Bounds::default(), 300.0);
        page.set_y(px(-500.0));
        assert_eq!((page.at(), page.offset_y()), (300.0, px(-300.0)));
        // What is below got shorter.
        page.lay(Bounds::default(), 120.0);
        assert_eq!(page.at(), 120.0);
        page.reset();
        assert_eq!(page.at(), 0.0);
    }
}
