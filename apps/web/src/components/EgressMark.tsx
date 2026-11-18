import type { SVGProps } from "react";

export function EgressMark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="0 0 10 12" xmlns="http://www.w3.org/2000/svg">
      <path d="M0 0H10V2.5H2.5V4.75H8.5V7.25H2.5V9.5H10V12H0Z" fill="currentColor" />
    </svg>
  );
}
