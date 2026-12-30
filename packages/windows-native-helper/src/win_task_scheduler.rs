//! Native Win32 Task Scheduler 2.0 COM client (`ITaskService`).
//! Replaces `schtasks.exe` localized text parsing and `powershell.exe Get-ScheduledTask`.

use serde::Serialize;
use std::{
    ffi::OsStr,
    os::windows::ffi::OsStrExt,
    ptr::{null, null_mut},
};
use windows_sys::Win32::{
    Foundation::{SysAllocString, SysFreeString, VARIANT_BOOL, VARIANT_FALSE, VARIANT_TRUE},
    System::{
        Com::{CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoUninitialize},
        Variant::{VARIANT, VT_EMPTY},
    },
};
use windows_sys::core::{GUID, HRESULT};

const CLSID_TASK_SCHEDULER: GUID = GUID::from_u128(0x0f87369f_a4e5_4cfc_bd3e_73e6154572dd);
const IID_ITASK_SERVICE: GUID = GUID::from_u128(0x2faba4c7_4da9_4013_9697_20cc3fd40f85);
const HRESULT_FILE_NOT_FOUND: HRESULT = 0x80070002u32 as i32;
const HRESULT_PATH_NOT_FOUND: HRESULT = 0x80070003u32 as i32;

#[derive(Debug, Serialize)]
pub struct TaskStatusResult {
    pub installed: bool,
    pub state: i32,
    pub enabled: bool,
    pub running: bool,
}

#[derive(Debug, Serialize)]
pub struct TaskActionResult {
    pub ok: bool,
    pub action: String,
    pub task_name: String,
    pub installed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
}

type Bstr = *const u16;

struct OwnedBstr(*const u16);
impl OwnedBstr {
    fn new(value: &str) -> Self {
        let wide: Vec<u16> = OsStr::new(value).encode_wide().chain(Some(0)).collect();
        let ptr = unsafe { SysAllocString(wide.as_ptr()) };
        Self(ptr)
    }
    fn as_ptr(&self) -> Bstr {
        self.0
    }
}
impl Drop for OwnedBstr {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { SysFreeString(self.0) };
        }
    }
}

struct ComGuard(bool);
impl ComGuard {
    fn init() -> Result<Self, String> {
        let hr = unsafe { CoInitializeEx(null(), COINIT_MULTITHREADED as u32) };
        // S_OK (0), S_FALSE (1), or RPC_E_CHANGED_MODE (0x80010106)
        if hr == 0 || hr == 1 {
            Ok(Self(true))
        } else if hr == 0x80010106u32 as i32 {
            Ok(Self(false))
        } else {
            Err(format!("CoInitializeEx failed: 0x{:08x}", hr as u32))
        }
    }
}
impl Drop for ComGuard {
    fn drop(&mut self) {
        if self.0 {
            unsafe { CoUninitialize() };
        }
    }
}

// Raw dual-interface vtables (IUnknown = 3 slots, IDispatch = 4 slots -> methods start at slot 7).
#[repr(C)]
struct IUnknownVtbl {
    query_interface: unsafe extern "system" fn(*mut core::ffi::c_void, *const GUID, *mut *mut core::ffi::c_void) -> HRESULT,
    add_ref: unsafe extern "system" fn(*mut core::ffi::c_void) -> u32,
    release: unsafe extern "system" fn(*mut core::ffi::c_void) -> u32,
}

#[repr(C)]
struct ITaskServiceVtbl {
    // IUnknown (0..2) + IDispatch (3..6)
    base: [usize; 7],
    get_folder: unsafe extern "system" fn(*mut core::ffi::c_void, Bstr, *mut *mut ITaskFolder) -> HRESULT,
    get_running_tasks: usize,
    new_task: usize,
    connect: unsafe extern "system" fn(*mut core::ffi::c_void, VARIANT, VARIANT, VARIANT, VARIANT) -> HRESULT,
}

#[repr(C)]
struct ITaskService {
    vtbl: *const ITaskServiceVtbl,
}

#[repr(C)]
struct ITaskFolderVtbl {
    base: [usize; 7],
    get_name: usize,
    get_path: usize,
    get_folder: usize,
    get_folders: usize,
    create_folder: usize,
    delete_folder: usize,
    get_task: unsafe extern "system" fn(*mut core::ffi::c_void, Bstr, *mut *mut IRegisteredTask) -> HRESULT,
    get_tasks: usize,
    delete_task: unsafe extern "system" fn(*mut core::ffi::c_void, Bstr, i32) -> HRESULT,
}

#[repr(C)]
struct ITaskFolder {
    vtbl: *const ITaskFolderVtbl,
}

#[repr(C)]
struct IRegisteredTaskVtbl {
    base: [usize; 7],
    get_name: usize,
    get_path: usize,
    get_state: unsafe extern "system" fn(*mut core::ffi::c_void, *mut i32) -> HRESULT,
    get_enabled: unsafe extern "system" fn(*mut core::ffi::c_void, *mut VARIANT_BOOL) -> HRESULT,
    put_enabled: unsafe extern "system" fn(*mut core::ffi::c_void, VARIANT_BOOL) -> HRESULT,
    run: unsafe extern "system" fn(*mut core::ffi::c_void, VARIANT, *mut *mut core::ffi::c_void) -> HRESULT,
    run_ex: usize,
    get_instances: usize,
    get_last_run_time: usize,
    get_last_task_result: usize,
    get_number_of_missed_runs: usize,
    get_next_run_time: usize,
    get_definition: usize,
    get_xml: usize,
    get_security_descriptor: usize,
    set_security_descriptor: usize,
    stop: unsafe extern "system" fn(*mut core::ffi::c_void, i32) -> HRESULT,
}

#[repr(C)]
struct IRegisteredTask {
    vtbl: *const IRegisteredTaskVtbl,
}

struct ComPtr<T>(*mut T);
impl<T> Drop for ComPtr<T> {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                let vtbl = *(self.0 as *const *const IUnknownVtbl);
                ((*vtbl).release)(self.0.cast());
            }
        }
    }
}

fn empty_variant() -> VARIANT {
    let mut v: VARIANT = unsafe { core::mem::zeroed() };
    v.Anonymous.Anonymous.vt = VT_EMPTY;
    v
}

unsafe fn connect_root_folder() -> Result<(ComPtr<ITaskService>, ComPtr<ITaskFolder>), String> {
    unsafe {
        let mut service_ptr: *mut core::ffi::c_void = null_mut();
        let hr = CoCreateInstance(
            &CLSID_TASK_SCHEDULER,
            null_mut(),
            CLSCTX_INPROC_SERVER,
            &IID_ITASK_SERVICE,
            &mut service_ptr,
        );
        if hr < 0 || service_ptr.is_null() {
            return Err(format!("CoCreateInstance(TaskScheduler) failed: 0x{:08x}", hr as u32));
        }
        let service = ComPtr(service_ptr.cast::<ITaskService>());
        let connect_hr = ((*(*service.0).vtbl).connect)(
            service.0.cast(),
            empty_variant(),
            empty_variant(),
            empty_variant(),
            empty_variant(),
        );
        if connect_hr < 0 {
            return Err(format!("ITaskService::Connect failed: 0x{:08x}", connect_hr as u32));
        }
        let root_name = OwnedBstr::new(r"\");
        let mut folder_ptr: *mut ITaskFolder = null_mut();
        let folder_hr = ((*(*service.0).vtbl).get_folder)(
            service.0.cast(),
            root_name.as_ptr(),
            &mut folder_ptr,
        );
        if folder_hr < 0 || folder_ptr.is_null() {
            return Err(format!("ITaskService::GetFolder(\\) failed: 0x{:08x}", folder_hr as u32));
        }
        Ok((service, ComPtr(folder_ptr)))
    }
}

fn normalize_task_path(task_name: &str) -> String {
    task_name.trim_start_matches('\\').to_owned()
}

pub fn query_task(task_name: &str) -> Result<TaskStatusResult, String> {
    let _com = ComGuard::init()?;
    unsafe {
        let (_service, folder) = connect_root_folder()?;
        let name = OwnedBstr::new(&normalize_task_path(task_name));
        let mut task_ptr: *mut IRegisteredTask = null_mut();
        let hr = ((*(*folder.0).vtbl).get_task)(folder.0.cast(), name.as_ptr(), &mut task_ptr);
        if hr == HRESULT_FILE_NOT_FOUND || hr == HRESULT_PATH_NOT_FOUND {
            return Ok(TaskStatusResult {
                installed: false,
                state: 0,
                enabled: false,
                running: false,
            });
        }
        if hr < 0 || task_ptr.is_null() {
            return Err(format!("ITaskFolder::GetTask failed: 0x{:08x}", hr as u32));
        }
        let task = ComPtr(task_ptr);
        let mut state: i32 = 0;
        let state_hr = ((*(*task.0).vtbl).get_state)(task.0.cast(), &mut state);
        if state_hr < 0 {
            return Err(format!("IRegisteredTask::get_State failed: 0x{:08x}", state_hr as u32));
        }
        let mut enabled_raw: VARIANT_BOOL = VARIANT_FALSE;
        let enabled_hr = ((*(*task.0).vtbl).get_enabled)(task.0.cast(), &mut enabled_raw);
        if enabled_hr < 0 {
            return Err(format!("IRegisteredTask::get_Enabled failed: 0x{:08x}", enabled_hr as u32));
        }
        // TASK_STATE: 0=Unknown, 1=Disabled, 2=Queued, 3=Ready, 4=Running
        let enabled = enabled_raw != VARIANT_FALSE && state != 1;
        Ok(TaskStatusResult {
            installed: true,
            state,
            enabled,
            running: state == 4,
        })
    }
}

pub fn control_task(action: &str, task_name: &str, arg: Option<&str>) -> Result<TaskActionResult, String> {
    let _com = ComGuard::init()?;
    let normalized = normalize_task_path(task_name);
    unsafe {
        let (_service, folder) = connect_root_folder()?;
        let name = OwnedBstr::new(&normalized);
        if action == "delete" {
            let hr = ((*(*folder.0).vtbl).delete_task)(folder.0.cast(), name.as_ptr(), 0);
            if hr == HRESULT_FILE_NOT_FOUND || hr == HRESULT_PATH_NOT_FOUND {
                return Ok(TaskActionResult {
                    ok: true,
                    action: action.to_owned(),
                    task_name: normalized,
                    installed: false,
                    state: None,
                    enabled: None,
                });
            }
            if hr < 0 {
                return Err(format!("ITaskFolder::DeleteTask failed: 0x{:08x}", hr as u32));
            }
            return Ok(TaskActionResult {
                ok: true,
                action: action.to_owned(),
                task_name: normalized,
                installed: false,
                state: None,
                enabled: None,
            });
        }

        let mut task_ptr: *mut IRegisteredTask = null_mut();
        let hr = ((*(*folder.0).vtbl).get_task)(folder.0.cast(), name.as_ptr(), &mut task_ptr);
        if hr == HRESULT_FILE_NOT_FOUND || hr == HRESULT_PATH_NOT_FOUND {
            return Ok(TaskActionResult {
                ok: false,
                action: action.to_owned(),
                task_name: normalized,
                installed: false,
                state: None,
                enabled: None,
            });
        }
        if hr < 0 || task_ptr.is_null() {
            return Err(format!("ITaskFolder::GetTask failed: 0x{:08x}", hr as u32));
        }
        let task = ComPtr(task_ptr);

        match action {
            "run" => {
                let mut running_ptr: *mut core::ffi::c_void = null_mut();
                let run_hr = ((*(*task.0).vtbl).run)(task.0.cast(), empty_variant(), &mut running_ptr);
                if !running_ptr.is_null() {
                    let vtbl = *(running_ptr as *const *const IUnknownVtbl);
                    ((*vtbl).release)(running_ptr);
                }
                if run_hr < 0 {
                    return Err(format!("IRegisteredTask::Run failed: 0x{:08x}", run_hr as u32));
                }
            }
            "stop" => {
                let stop_hr = ((*(*task.0).vtbl).stop)(task.0.cast(), 0);
                if stop_hr < 0 {
                    return Err(format!("IRegisteredTask::Stop failed: 0x{:08x}", stop_hr as u32));
                }
            }
            "set-enabled" => {
                let flag = match arg {
                    Some("true") => VARIANT_TRUE,
                    Some("false") => VARIANT_FALSE,
                    _ => return Err("set-enabled requires true or false".to_owned()),
                };
                let set_hr = ((*(*task.0).vtbl).put_enabled)(task.0.cast(), flag);
                if set_hr < 0 {
                    return Err(format!("IRegisteredTask::put_Enabled failed: 0x{:08x}", set_hr as u32));
                }
            }
            _ => return Err(format!("Unsupported task action: {action}")),
        }

        let mut state: i32 = 0;
        let _ = ((*(*task.0).vtbl).get_state)(task.0.cast(), &mut state);
        let mut enabled_raw: VARIANT_BOOL = VARIANT_FALSE;
        let _ = ((*(*task.0).vtbl).get_enabled)(task.0.cast(), &mut enabled_raw);
        Ok(TaskActionResult {
            ok: true,
            action: action.to_owned(),
            task_name: normalized,
            installed: true,
            state: Some(state),
            enabled: Some(enabled_raw != VARIANT_FALSE && state != 1),
        })
    }
}
