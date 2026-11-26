type LoadingIndicatorProps = {
  label?: string;
  className?: string;
  hideLabel?: boolean;
  variant?: "default" | "ai";
};

export default function LoadingIndicator({
  label = "Loading...",
  className = "",
  hideLabel = false,
  variant = "default",
}: LoadingIndicatorProps) {
  return (
    <span role="status" className={`inline-flex items-center gap-2 align-middle ${className}`}>
      <span
        aria-hidden="true"
        className={`loading-dice h-8 w-8 shrink-0${variant === "ai" ? " loading-dice--ai" : ""}`}
      />
      <span className={hideLabel ? "sr-only" : undefined}>{label}</span>
    </span>
  );
}
