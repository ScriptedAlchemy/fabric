import Darwin
import Foundation
import Virtualization

func fail(_ message: String, _ status: Int32 = 1) -> Never {
    FileHandle.standardError.write(Data(("unkernel-vz: " + message + "\n").utf8))
    exit(status)
}

struct Probe: Encodable {
    let supported = VZVirtualMachine.isSupported
    let architecture = "arm64"
    let nativeJobProtocol = 4
    let hostSockets = true
    let minCpus = VZVirtualMachineConfiguration.minimumAllowedCPUCount
    let maxCpus = VZVirtualMachineConfiguration.maximumAllowedCPUCount
    let minMemoryBytes = VZVirtualMachineConfiguration.minimumAllowedMemorySize
    let maxMemoryBytes = VZVirtualMachineConfiguration.maximumAllowedMemorySize
}

func bootConfiguration(_ args: ArraySlice<String>) throws -> VZVirtualMachineConfiguration {
    let allowed = ["--kernel", "--initrd", "--disks", "--append", "--cpus", "--memory-mib", "--job", "--shares", "--exports", "--network", "--gate"]
    var options: [String: String] = [:]
    var pairs = args.makeIterator()
    while let option = pairs.next() {
        guard allowed.contains(option), options[option] == nil, let value = pairs.next() else {
            fail("unexpected, duplicated or incomplete option \(option)", 2)
        }
        options[option] = value
    }
    let probe = Probe()
    guard probe.supported else { fail("hardware virtualization is unavailable") }
    guard let kernel = options["--kernel"], !kernel.isEmpty else { fail("--kernel is required", 2) }
    guard let cpus = Int(options["--cpus"] ?? ""), (probe.minCpus...probe.maxCpus).contains(cpus) else {
        fail("--cpus must be between \(probe.minCpus) and \(probe.maxCpus)", 2)
    }
    let mib: UInt64 = 1024 * 1024
    guard let memory = UInt64(options["--memory-mib"] ?? ""), memory <= probe.maxMemoryBytes / mib,
          memory * mib >= probe.minMemoryBytes else { fail("--memory-mib is outside the host limit", 2) }

    let config = VZVirtualMachineConfiguration()
    config.cpuCount = cpus
    config.memorySize = memory * mib
    let loader = VZLinuxBootLoader(kernelURL: URL(fileURLWithPath: kernel))
    if let initrd = options["--initrd"] { loader.initialRamdiskURL = URL(fileURLWithPath: initrd) }
    loader.commandLine = options["--append"] ?? ""
    config.bootLoader = loader
    if let disks = options["--disks"] {
        struct Disk: Decodable { let host: String; let serial: String; let readOnly: Bool; let reserved: Bool? }
        config.storageDevices = try JSONDecoder().decode([Disk].self, from: Data(disks.utf8)).map { disk in
            // The work disk goes with its VM, so nothing the guest syncs there has to reach the host's disk.
            let device = VZVirtioBlockDeviceConfiguration(attachment: try VZDiskImageStorageDeviceAttachment(
                url: URL(fileURLWithPath: disk.host), readOnly: disk.readOnly, cachingMode: .automatic,
                synchronizationMode: disk.reserved == true ? .none : .full))
            device.blockDeviceIdentifier = disk.serial
            return device
        }
    }
    let console = VZVirtioConsoleDeviceSerialPortConfiguration()
    console.attachment = VZFileHandleSerialPortAttachment(fileHandleForReading: .standardInput, fileHandleForWriting: .standardOutput)
    // Linux writes to its console during boot. VZ can reject those writes while a multiport console is still closed.
    config.serialPorts = [console]
    if options["--job"] == "1" {
        let device = VZVirtioConsoleDeviceConfiguration()
        let control = VZVirtioConsolePortConfiguration()
        control.name = "fabric.control"
        control.attachment = VZFileHandleSerialPortAttachment(
            fileHandleForReading: FileHandle(fileDescriptor: 3, closeOnDealloc: true),
            fileHandleForWriting: FileHandle(fileDescriptor: 4, closeOnDealloc: true))
        device.ports[1] = control
        if let exports = options["--exports"] {
            let names = try JSONDecoder().decode([String].self, from: Data(exports.utf8))
            for (index, name) in names.enumerated() {
                let handle = FileHandle(fileDescriptor: Int32(index + 5), closeOnDealloc: true)
                let port = VZVirtioConsolePortConfiguration()
                port.name = name
                port.attachment = VZFileHandleSerialPortAttachment(fileHandleForReading: handle, fileHandleForWriting: handle)
                device.ports[index + 2] = port
            }
        }
        config.consoleDevices = [device]
        if let shares = options["--shares"] {
            struct Share: Decodable { let host: String; let tag: String; let readOnly: Bool }
            config.directorySharingDevices = try JSONDecoder().decode([Share].self, from: Data(shares.utf8)).map { share in
                let device = VZVirtioFileSystemDeviceConfiguration(tag: share.tag)
                device.share = VZSingleDirectoryShare(directory: VZSharedDirectory(
                    url: URL(fileURLWithPath: share.host), readOnly: share.readOnly))
                return device
            }
        }
    }
    if let network = options["--network"] {
        guard network == "direct", options["--job"] == "1", let gate = Int32(options["--gate"] ?? "") else {
            fail("expected --network direct and --gate for a job", 2)
        }
        // One Ethernet frame per datagram. Neither end is a host network interface.
        var pair: [Int32] = [-1, -1]
        guard socketpair(AF_UNIX, SOCK_DGRAM, 0, &pair) == 0 else { fail("cannot create the guest network socket pair") }
        for fd in pair {
            var send: Int32 = 16384
            var receive = send * 4
            let size = socklen_t(MemoryLayout<Int32>.size)
            guard setsockopt(fd, SOL_SOCKET, SO_SNDBUF, &send, size) == 0,
                  setsockopt(fd, SOL_SOCKET, SO_RCVBUF, &receive, size) == 0 else { fail("cannot size the guest network buffers") }
        }
        guard let argument = FabricNetworkStart(pair[1], gate) else { fail("cannot start the guest network") }
        defer { free(argument) }
        loader.commandLine += " " + String(cString: argument)
        let nic = VZVirtioNetworkDeviceConfiguration()
        nic.attachment = VZFileHandleNetworkDeviceAttachment(fileHandle: FileHandle(fileDescriptor: pair[0], closeOnDealloc: true))
        config.networkDevices = [nic]
    }
    config.entropyDevices = [VZVirtioEntropyDeviceConfiguration()]
    try config.validate()
    return config
}

final class Lifecycle: NSObject, VZVirtualMachineDelegate {
    func guestDidStop(_ vm: VZVirtualMachine) { exit(0) }
    func virtualMachine(_ vm: VZVirtualMachine, didStopWithError error: Error) { fail(error.localizedDescription) }
}

let args = CommandLine.arguments.dropFirst()
if args.elementsEqual(["probe"]) {
    FileHandle.standardOutput.write(try JSONEncoder().encode(Probe()))
    FileHandle.standardOutput.write(Data([10]))
    exit(0)
}
guard args.first == "boot" else { fail("expected probe or boot", 2) }

let bootStarted = DispatchTime.now().uptimeNanoseconds
func bootProgress(_ phase: String) {
    let milliseconds = (DispatchTime.now().uptimeNanoseconds - bootStarted) / 1_000_000
    FileHandle.standardError.write(Data("unkernel-vz: +\(milliseconds)ms \(phase)\n".utf8))
}
bootProgress("helper started")

// VZ ties the VM to this process. Terminating it also handles a wedged guest.
let parent = getppid()
guard parent > 1 else { fail("launcher exited") }
let launcher = DispatchSource.makeProcessSource(identifier: parent, eventMask: .exit, queue: .main)
launcher.setEventHandler { exit(1) }
launcher.activate()
guard getppid() == parent else { fail("launcher exited") }

do {
    let config = try bootConfiguration(args.dropFirst())
    bootProgress("configuration validated")
    let vm = VZVirtualMachine(configuration: config, queue: .main)
    bootProgress("VM created")
    let lifecycle = Lifecycle()
    vm.delegate = lifecycle
    DispatchQueue.main.async {
        bootProgress("calling VZ start")
        vm.start { result in
            if case .failure(let error) = result { fail(error.localizedDescription) }
            bootProgress("VZ start completed")
        }
    }
    withExtendedLifetime((vm, lifecycle, launcher)) { dispatchMain() }
} catch { fail(error.localizedDescription) }
