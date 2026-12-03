import { useRef, type ChangeEvent } from "react";
import { ImagePlus, Camera, X } from "lucide-react";

/** Lets staff choose an existing ID image or capture one with a phone camera. */
export function GuestImagePicker({
  file,
  onChange,
}: {
  file: File | null;
  onChange: (file: File | null) => void;
}) {
  const cameraInput = useRef<HTMLInputElement>(null);
  const galleryInput = useRef<HTMLInputElement>(null);
  const select = (event: ChangeEvent<HTMLInputElement>) => {
    onChange(event.currentTarget.files?.[0] ?? null);
    event.currentTarget.value = "";
  };

  return (
    <div className="guest-image-picker">
      <input
        ref={cameraInput}
        className="visually-hidden"
        type="file"
        accept="image/jpeg,image/png,image/webp"
        capture="environment"
        onChange={select}
        aria-label="Take an ID photo with the camera"
      />
      <input
        ref={galleryInput}
        className="visually-hidden"
        type="file"
        accept="image/jpeg,image/png,image/webp"
        onChange={select}
        aria-label="Choose an ID photo from this device"
      />
      <div className="guest-image-picker-actions">
        <button type="button" className="secondary-button" onClick={() => cameraInput.current?.click()}>
          <Camera size={15} /> Take photo
        </button>
        <button type="button" className="secondary-button" onClick={() => galleryInput.current?.click()}>
          <ImagePlus size={15} /> Choose from device
        </button>
      </div>
      {file && (
        <div className="guest-image-selected">
          <span>{file.name}</span>
          <button type="button" className="text-button" onClick={() => onChange(null)} aria-label="Remove selected photo">
            <X size={15} /> Remove
          </button>
        </div>
      )}
    </div>
  );
}
