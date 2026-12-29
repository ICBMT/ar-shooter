import { useEffect, useState } from "react";
import RoomClient from "@/components/RoomClient";
import RotateGate from "@/components/RotateGate";
import Home from "@/screens/Home";

/** Hash routing (#/room/CODE) works from the Node server and from any static host. */
function useRoomCode() {
  const read = () => /^#\/room\/([A-Za-z0-9]{1,8})/.exec(location.hash)?.[1].toUpperCase() ?? null;
  const [code, setCode] = useState(read);
  useEffect(() => {
    const onChange = () => {
      setCode(read());
      window.scrollTo(0, 0);
    };
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return code;
}

export default function App() {
  const code = useRoomCode();
  return (
    <>
      {code ? <RoomClient key={code} code={code} /> : <Home />}
      <RotateGate />
    </>
  );
}
