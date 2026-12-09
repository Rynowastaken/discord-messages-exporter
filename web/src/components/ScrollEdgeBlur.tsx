export default function ScrollEdgeBlur() {
  return (
    <div className="scroll-edge-blur" aria-hidden="true">
      <div className="edge-blur-step" data-step="1" />
      <div className="edge-blur-step" data-step="2" />
      <div className="edge-blur-step" data-step="3" />
      <div className="edge-blur-step" data-step="4" />
      <div className="edge-blur-shade" />
    </div>
  );
}
