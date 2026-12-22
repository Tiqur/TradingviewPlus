class PositionToolOrders extends Feature {

  constructor() {
    super(
      'Position Tool Orders',
      '"Create limit order" on a long/short position also fills in its TP, SL and lot size. You still place the order',
      true,
      {
        key: null,
        ctrl: false,
        shift: false,
        alt: false,
        meta: false
      },
      Category.XM,
      false
    );
  }

  onMouseDown() {};
  onMouseMove() {};
  onKeyDown() {};
  onMouseWheel() {};
  onKeyUp() {};

  init() {
    window.TVP_Platform?.setPositionToolOrders?.(this.isEnabled());
  }

  public toggleEnabled() {
    super.toggleEnabled();
    window.TVP_Platform?.setPositionToolOrders?.(this.isEnabled());
  }
}
