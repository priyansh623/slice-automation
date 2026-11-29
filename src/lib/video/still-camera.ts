/** Added to every video request at the moment it is sent (the stored prompt is not changed). The owner wants no camera movement; zooms are an editor's choice. */
export const STILL_CAMERA = 'Camera: completely static, locked off on a tripod. The same framing and distance from the first frame to the last: no zoom, no push-in, no pull-back, no pan, no reframing. The person may move; the camera does not.';
export const withStillCamera = (prompt: string): string => `${prompt.trim()}\n\n${STILL_CAMERA}`;
