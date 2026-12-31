/** 固定在最底层的柔和光晕背景，为毛玻璃表面提供可感知的色彩与层次。 */
export function AmbientBackdrop() {
  return (
    <div className="ambient" aria-hidden="true">
      <span className="orb orb-1" />
      <span className="orb orb-2" />
      <span className="orb orb-3" />
      <span className="orb orb-4" />
    </div>
  );
}
