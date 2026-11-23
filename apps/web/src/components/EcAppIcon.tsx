// The production icon, as GitHub shows the Egress Code app, whatever this build's channel.
import appIconUrl from "../../../../assets/prod/black-web-apple-touch-180.png";

export function EcAppIcon(props: { readonly className?: string }) {
  return <img src={appIconUrl} alt="" className={props.className} />;
}
