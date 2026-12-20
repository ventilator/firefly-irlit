//! Native Windows Media Foundation YUY2 16-bit raw capture + DirectShow IAMCameraControl shutter.
//! Zero FFmpeg dependency.

use crate::calibration::{HEIGHT, PIXELS, RAW_META_HEIGHT, WIDTH};
use crate::camera::CameraSource;
use windows::core::{Interface, GUID, PWSTR, VARIANT};
use windows::Win32::Media::DirectShow::{
    IAMCameraControl, IBaseFilter, ICreateDevEnum, CameraControl_Flags_Manual, CameraControl_Zoom,
};
use windows::Win32::Media::MediaFoundation::{
    IMFAttributes, IMFMediaSource, IMFMediaType, IMFSourceReader, MFCreateAttributes,
    MFCreateSourceReaderFromMediaSource, MFEnumDeviceSources, MFMediaType_Video,
    MFStartup, MFVideoFormat_YUY2, MF_DEVSOURCE_ATTRIBUTE_FRIENDLY_NAME,
    MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE, MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_GUID,
    MF_MT_FRAME_SIZE, MF_MT_MAJOR_TYPE, MF_MT_SUBTYPE, MF_SOURCE_READER_FIRST_VIDEO_STREAM,
    MF_VERSION,
};
use windows::Win32::System::Com::StructuredStorage::IPropertyBag;
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, IEnumMoniker, IMoniker,
    CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};

const CLSID_SYSTEM_DEVICE_ENUM: GUID = GUID::from_u128(0x62BE5D10_60EB_11d0_BD3B_00A0C911CE86);
const CLSID_VIDEO_INPUT_DEVICE_CATEGORY: GUID =
    GUID::from_u128(0x860BB310_5D01_11d0_BD3B_00A0C911CE86);

const MFSTARTUP_NOSOCKET: u32 = 1;

pub struct WindowsCamera {
    name: String,
    reader: IMFSourceReader,
    shutter_control: Option<IAMCameraControl>,
    frame_height: usize,
}

// SAFETY: The camera is owned exclusively by one dedicated capture thread in CameraManager.
unsafe impl Send for WindowsCamera {}

impl WindowsCamera {
    pub fn open() -> Result<Self, String> {
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET)
                .map_err(|e| format!("MFStartup failed: {e}"))?;

            let mut attrs: Option<IMFAttributes> = None;
            MFCreateAttributes(&mut attrs, 1)
                .map_err(|e| format!("MFCreateAttributes failed: {e}"))?;
            let attrs = attrs.ok_or("MFCreateAttributes returned null")?;
            attrs
                .SetGUID(
                    &MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE,
                    &MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_GUID,
                )
                .map_err(|e| format!("SetGUID failed: {e}"))?;

            let mut devices_ptr = std::ptr::null_mut();
            let mut count = 0u32;
            MFEnumDeviceSources(&attrs, &mut devices_ptr, &mut count)
                .map_err(|e| format!("MFEnumDeviceSources failed: {e}"))?;

            if count == 0 || devices_ptr.is_null() {
                return Err("No USB video capture devices found.".into());
            }

            let devices = std::slice::from_raw_parts(devices_ptr, count as usize);
            let mut found = None;

            for act_opt in devices {
                let Some(act) = act_opt else { continue };
                let friendly = read_friendly_name(act).unwrap_or_else(|| "USB Camera".into());
                let Ok(source): Result<IMFMediaSource, _> = act.ActivateObject() else {
                    continue;
                };
                let Ok(reader) = MFCreateSourceReaderFromMediaSource(&source, None) else {
                    continue;
                };
                if let Some((h, media_type)) = find_thermal_yuy2_type(&reader) {
                    if reader
                        .SetCurrentMediaType(
                            MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32,
                            None,
                            &media_type,
                        )
                        .is_ok()
                    {
                        let shutter = open_directshow_shutter(&friendly).ok();
                        found = Some(WindowsCamera {
                            name: friendly,
                            reader,
                            shutter_control: shutter,
                            frame_height: h,
                        });
                        break;
                    }
                }
            }

            CoTaskMemFree(Some(devices_ptr as *const _));

            found.ok_or_else(|| {
                "No 256x196 or 256x192 YUY2 thermal camera found. Connect the T2S+ camera and retry."
                    .into()
            })
        }
    }
}

impl CameraSource for WindowsCamera {
    fn name(&self) -> String {
        self.name.clone()
    }

    fn shutter_supported(&self) -> bool {
        self.shutter_control.is_some()
    }

    fn close_shutter(&mut self) -> Result<(), String> {
        let ctrl = self
            .shutter_control
            .as_ref()
            .ok_or_else(|| "DirectShow shutter control is unavailable for this camera.".to_string())?;
        unsafe {
            ctrl.Set(
                CameraControl_Zoom.0,
                0x8000,
                CameraControl_Flags_Manual.0,
            )
            .map_err(|e| format!("DirectShow shutter command failed: {e}"))
        }
    }

    fn read_frame(&mut self) -> Result<Vec<u16>, String> {
        unsafe {
            for _ in 0..16 {
                let mut stream_idx = 0u32;
                let mut flags = 0u32;
                let mut timestamp = 0i64;
                let mut sample = None;
                self.reader
                    .ReadSample(
                        MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32,
                        0,
                        Some(&mut stream_idx),
                        Some(&mut flags),
                        Some(&mut timestamp),
                        Some(&mut sample),
                    )
                    .map_err(|e| format!("ReadSample failed: {e}"))?;

                let Some(sample) = sample else {
                    continue;
                };
                let buffer = sample
                    .ConvertToContiguousBuffer()
                    .map_err(|e| format!("ConvertToContiguousBuffer failed: {e}"))?;
                let mut ptr = std::ptr::null_mut();
                let mut max_len = 0u32;
                let mut cur_len = 0u32;
                buffer
                    .Lock(&mut ptr, Some(&mut max_len), Some(&mut cur_len))
                    .map_err(|e| format!("IMFMediaBuffer::Lock failed: {e}"))?;

                let expected_min = PIXELS * 2;
                let res = if (cur_len as usize) < expected_min {
                    Err(format!(
                        "Truncated YUY2 frame: got {cur_len} bytes, expected at least {expected_min}."
                    ))
                } else {
                    let bytes = std::slice::from_raw_parts(ptr, expected_min);
                    let mut out = Vec::with_capacity(PIXELS);
                    for chunk in bytes.chunks_exact(2) {
                        out.push(u16::from_le_bytes([chunk[0], chunk[1]]));
                    }
                    Ok(out)
                };
                let _ = buffer.Unlock();
                return res;
            }
            Err("Camera delivered no video samples.".into())
        }
    }
}

unsafe fn read_friendly_name(act: &windows::Win32::Media::MediaFoundation::IMFActivate) -> Option<String> {
    let mut name_ptr = PWSTR::null();
    let mut len = 0u32;
    if act
        .GetAllocatedString(&MF_DEVSOURCE_ATTRIBUTE_FRIENDLY_NAME, &mut name_ptr, &mut len)
        .is_ok()
        && !name_ptr.is_null()
    {
        let s = name_ptr.to_string().ok();
        CoTaskMemFree(Some(name_ptr.0 as *const _));
        s
    } else {
        None
    }
}

unsafe fn find_thermal_yuy2_type(reader: &IMFSourceReader) -> Option<(usize, IMFMediaType)> {
    let mut fallback_192: Option<(usize, IMFMediaType)> = None;
    for idx in 0..128u32 {
        let Ok(mt) = reader.GetNativeMediaType(MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32, idx) else {
            break;
        };
        let Ok(major) = mt.GetGUID(&MF_MT_MAJOR_TYPE) else { continue };
        if major != MFMediaType_Video {
            continue;
        }
        let Ok(sub) = mt.GetGUID(&MF_MT_SUBTYPE) else { continue };
        if sub != MFVideoFormat_YUY2 {
            continue;
        }
        let Ok(size) = mt.GetUINT64(&MF_MT_FRAME_SIZE) else { continue };
        let w = (size >> 32) as usize;
        let h = (size & 0xFFFF_FFFF) as usize;
        if w == WIDTH && h == RAW_META_HEIGHT {
            return Some((h, mt));
        }
        if w == WIDTH && h == HEIGHT && fallback_192.is_none() {
            fallback_192 = Some((h, mt));
        }
    }
    fallback_192
}

unsafe fn open_directshow_shutter(device_name: &str) -> Result<IAMCameraControl, String> {
    let dev_enum: ICreateDevEnum = CoCreateInstance(
        &CLSID_SYSTEM_DEVICE_ENUM,
        None,
        CLSCTX_INPROC_SERVER,
    )
    .map_err(|e| format!("CoCreateInstance(SystemDeviceEnum) failed: {e}"))?;

    let mut enum_moniker: Option<IEnumMoniker> = None;
    dev_enum
        .CreateClassEnumerator(&CLSID_VIDEO_INPUT_DEVICE_CATEGORY, &mut enum_moniker, 0)
        .map_err(|e| format!("CreateClassEnumerator failed: {e}"))?;
    let enum_moniker = enum_moniker.ok_or("No DirectShow video devices found.")?;

    let mut arr: [Option<IMoniker>; 1] = [None];
    let mut fetched = 0u32;
    while enum_moniker.Next(&mut arr, Some(&mut fetched)).is_ok() && fetched > 0 {
        if let Some(moniker) = arr[0].take() {
            let bag: Result<IPropertyBag, _> = moniker.BindToStorage(None, None);
            if let Ok(bag) = bag {
                let mut var = VARIANT::default();
                let prop: Vec<u16> = "FriendlyName\0".encode_utf16().collect();
                if bag.Read(windows::core::PCWSTR(prop.as_ptr()), &mut var, None).is_ok() {
                    if var.to_string() == device_name {
                        if let Ok(filter) = moniker.BindToObject::<_, _, IBaseFilter>(None, None) {
                            if let Ok(ctrl) = filter.cast::<IAMCameraControl>() {
                                return Ok(ctrl);
                            }
                        }
                    }
                }
            }
        }
    }
    Err(format!(
        "DirectShow IAMCameraControl not found for '{device_name}'."
    ))
}
