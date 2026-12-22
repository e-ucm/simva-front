/**
 * @typedef {string} RequestUrl - url to send the request to
 * @typedef {object} JsonRequestBody - data to send in the request (formatted as a JSON object)
 * @typedef {FormData} FormDataRequestBody - data to send in the request (formatted as a FormData object)
 * @typedef {function} RequestCallback - function to call when the request gets a response (either on success or on error) 
 */

var Utils = {
	/**
	 * Show a toast with a message
	 * @param {string} header - text of the toast header
	 * @param {string} message - text of the toast message
	 * @param {string} type - type of the icon/color the toast will have
	 * @param {string} position - side of the viewport where the toast will appear
	 * @param {boolean | number} stack - false if the messages can't stack on top of each other. 
	 * 									 Otherwise, max amount of messages that can be stacked at a time
	 */
	showToast: function(header, message, type, position = "top-right", stack = 5) {
		if (typeof $ !== "undefined" && $.toast) {
			$.toast({
				heading: header,
				text: message,
				icon: type,
				position: position,
				stack: stack
			});
		}
	},
	
	
	// --- JQUERY AJAX WRAPPERS ---
	
	/**
	 * Send a GET request to the specified url
	 * @param {RequestUrl} url
	 * @param {RequestCallback} callback
	 */
	get: function(url, callback) {
		$.ajax({
			type: "GET",
			url: url,
			contentType: "application/json",
			dataType: "json",
			cache: false,
			success: function(data) {
				callback(null, data);
			},
			error: function(error) {
				callback(error);
			},
		});
	},
	
	/**
	 * Send a POST request to the specified url where the request body is a JSON object 
	 * @param {RequestUrl} url
	 * @param {JsonRequestBody} body
	 * @param {RequestCallback} callback
	 */
	post: function(url, body, callback) {
		$.ajax({
			type: "POST",
			url: url,
			data: JSON.stringify(body),
			contentType: "application/json",
			dataType: "json",
			cache: false,
			success: function(data) {
				callback(null, data);
			},
			error: function(error) {
				callback(error);
			},
		});
	},

	/**
	 * Send a POST request to the specified url where the request body is a FormData object
	 * @param {RequestUrl} url
	 * @param {FormDataRequestBody} body
	 * @param {RequestCallback} callback
	 */
	postForm: function(url, formData, callback) {
	    $.ajax({
	       type: "POST",
	       url: url,
	       data: formData,
	       processData: false,
	       contentType: false,
	       cache: false,
	       success: function(data) {
		       callback(null, data);
	       },
	       error: function(error) {
		       callback(error);
	       },
	    });
	},

	/**
	 * Send a PATCH request to the specified url where the request body is a JSON object 
	 * @param {RequestUrl} url
	 * @param {JsonRequestBody} body
	 * @param {RequestCallback} callback
	 */
	patch: function(url, body, callback) {
		$.ajax({
			type: "PATCH",
			url: url,
			data: JSON.stringify(body),
			contentType: "application/json",
			dataType: "json",
			cache: false,
			success: function(data) {
				callback(null, data);
			},
			error: function(error) {
				callback(error);
			},
		});
	},

	/**
	 * Send a PATCH request to the specified url where the request body is a FormData object
	 * @param {RequestUrl} url
	 * @param {FormDataRequestBody} body
	 * @param {RequestCallback} callback
	 */
	patchForm: function(url, formData, callback) {
	    $.ajax({
	       type: "PATCH",
	       url: url,
	       data: formData,
	       processData: false,
	       contentType: false,
	       cache: false,
	       success: function(data) {
		       callback(null, data);
	       },
	       error: function(error) {
		       callback(error);
	       },
	    });
	},

	/**
	 * Send a PUT request to the specified url where the request body is a JSON object 
	 * @param {RequestUrl} url
	 * @param {JsonRequestBody} body
	 * @param {RequestCallback} callback
	 */
	put: function(url, body, callback) {
		$.ajax({
			type: "PUT",
			url: url,
			data: JSON.stringify(body),
			contentType: "application/json",
			dataType: "json",
			cache: false,
			success: function(data) {
				callback(null, data);
			},
			error: function(error) {
				callback(error);
			},
		});
	},


	/**
	 * Send a DELETE request to the specified url
	 * @param {RequestUrl} url
	 * @param {RequestCallback} callback
	 */
	delete: function(url, callback) {
		$.ajax({
			type: "DELETE",
			url: url,
			contentType: "application/json",
			dataType: "json",
			cache: false,
			success: function(data) {
				callback(null, data);
			},
			error: function(error) {
				callback(error);
			},
		});
	},
		
	
	// --- FLOATING MODAL ---

	/**
	 * Convert a html form into an object containing its data. For a form field to
	 * be included in the returned object, it must include the "name" property 
	 * @param {object} $form - jquery object of the form
	 * @returns {object} - object containing the form data, where each key is the "name" property of each form field
	 */
	getFormData: function($form) {
		// Get an array of objects where each object contains the data of each form field
	    const unindexed_array = $form.serializeArray();
		
		// Convert the array into an object, using the "name" property of the form field as the key
	    let indexed_array = {};
	    $.map(unindexed_array, function(n, i) {
	        indexed_array[n["name"]] = n["value"];
	    });
		
	    return indexed_array;
	},
	

	showFloatingModal: function(modalId = "floating_modal") {
		const $modal = $(`#${modalId}`);
		if ($modal.is("dialog")) {
			$modal[0].showModal();
		}
		else {
			$modal.show();
		}
		$modal.find(".floating-modal-close").show();
	},

	hideFloatingModal: function(modalId = "floating_modal") {
		const $modal = $(`#${modalId}`);
		if ($modal.is("dialog")) {
			$modal[0].close();
		}
		else {
			$modal.hide();
		}
		$modal.removeClass("is-iframe");
		$modal.find(".floating-modal-content").empty();
	},

	
	/**
	 * Show/hide a floating menu that contains an iframe 
	 * @param {string} url - url to open in the iframe  
	 */
	toggleFloatingModal: function(url, modalId = "floating_modal") {
		const $modal = $(`#${modalId}`);
		if ($modal.is("visible")) {
			this.hideFloatingModal(modalId);
		} else {
			// Remove all previous contents from the floating menu
			const $content = $modal.find(".floating-modal-content").empty();

			// Switch to iframe mode
			$modal.addClass("is-iframe");

			// Add the iframe and a loader to the floating menu
			const $iframe = $("<iframe class='iframe' frameborder=0></iframe>");
			const $loader = $(`
				<div class="floating-modal-iframe-loader">
					<div class="lds-roller"><div></div><div></div><div></div>
					<div></div><div></div><div></div><div></div><div></div></div>
				</div>
			`);
			$content.append($loader).append($iframe);
			$content.find(".iframe").hide();
			// Set the iframe url
			$iframe.attr("src", url);

			$iframe.on("load", function() {
				$loader.remove();
				$content.find(".iframe").show();
			});

			this.showFloatingModal(modalId);
		}
	},

	/**
	 * Show/hide html contents in a floating menu 
	 * @param {string} html - html string to show in the floating menu
	 */
	toggleHTMLInFloatingModal: function(html, modalId="floating_modal") {
		const $modal = $(`#${modalId}`);
		if ($modal.is("visible")) {
			this.hideFloatingModal(modalId);
		} else {
			// Remove all previous contents from the floating menu and append the html contents 
			 $modal.find(".floating-modal-content")
					.empty()
					.append(html);
			this.showFloatingModal(modalId);
		}
	},

	/**
	 * Show/hide a form inside a floating menu
	 * @param {string} formId - id attribute of the form 
	 * @param {string} modalId - id attribute of the modal to open the form in 
	 */
	toggleFormInFloatingModal: function(formId, modalId = "floating_modal") {
		const $modal = $(`#${modalId}`);
		const $modalContent = $modal.find(".floating-modal-content");
		$modalContent.empty();
		
		if ($modal.is("visible") || $modal.attr("open")) {
			this.hideFloatingModal(modalId);
		} else {
			if (formId === modalId) {
				this.showFloatingModal(modalId);
			} 
			else {
				$modal.find(".floating-modal-close").show();
				const $form = $(`#${formId}`);
				const $newForm = $form.clone();
				$modalContent.append($newForm);
				$newForm.show();
				this.showFloatingModal(modalId);
			};
		}
	},

	/**
	 * Hides the submit button of the floating form and shows the loader
	 */
	toggleSubmit : function(modalId = "floating_modal") {
		const $modal = $(`#${modalId}`);
		$modal.find("input[type='submit']").toggle();
		$modal.find(".loader").toggle();
		$modal.find(".floating-modal-close").toggle();
	},


	/**
	 * Select the chosen tab of a tabs group inside of a container and show the chosen tab contents 
	 * @param {string} tabButton - id / html element reference of the button that calls this function
	 * @param {string} parentContainer - id / html element reference of the element containing both the tab buttons and each tab's contents to show
	 * @param {string} tabContents - id / html element reference of the element to show
	 */
	changeTab : function(tabButton, parentContainer, tabContents) {
		// Support both string id and direct element reference
		let $parent = typeof parentContainer === "string" ? $(`#${parentContainer}`) : $(parentContainer);
		let $tabButton = typeof tabButton === "string" ? $(`#${tabButton}`) : $(tabButton);
		let $tabContents = typeof tabContents === "string" ? $(`#${tabContents}`) : $(tabContents);
		
		// Find the first .tabs header of the parent
		const $tabsHeader = $parent.find(".tabs").first();
		$tabsHeader.find(".tab").removeClass("selected");
		$tabButton.addClass("selected");

		// Hide all .subform elements inside the parent
		$parent.find(".subform").each(function() {
			$(this).hide().removeClass("selected");
			if (this.hasAttribute("hidden")) {
				this.removeAttribute("hidden");
			}
			this.style.display = "none";
		});

		// Show and select the requested contents by id (must be inside the parent)
		let $target = $parent.find($tabContents);
		if ($target.length === 0) {
			// fallback: try global if not found inside parent
			$target = $($tabContents);
		}
		$target.show().addClass("selected");
	},


	// --- DOWNLOAD DATA ---

	/**
	 * Check if the url is a download url
	 * @param {string} url - url to check
	 * @returns {boolean} - true if the URL is an absolute or protocol-relative URL 
	 * (like https://example.com or //cdn.example.com) or a root-relative path (like /home)
	 */
	isDownloadUrl: function(url) {
		if (typeof url !== "string") {
			return false;
		}
		return /^(https?:)?\/\//.test(url) || url.startsWith("/");
	},

	/**
	 * Download text content as a file
	 * @param {string} filename - Name of the file to download
	 * @param {string} text - Text content to download
	 */
	download: function(filename, text) {
		let element = document.createElement("a");
		element.setAttribute("href", `data:text/plain;charset=utf-8, ${encodeURIComponent(text)}`);
		element.setAttribute("download", filename);

		element.style.display = "none";
		document.body.appendChild(element);

		element.click();

		document.body.removeChild(element);
	},

	/**
	 * Download content from a source as a file
	 * @param {string} source - URL or text content to download
	 * @param {string} filename - Name of the file to download
	 * @param {string} errorHeading - Heading to display in case of error
	 */
	downloadContent: function(source, filename, errorHeading) {
		if (!this.isDownloadUrl(source)) {
			this.download(filename, source);
			return;
		}

		fetch(source)
			.then((response) => {
				if (!response.ok) {
					throw new Error(`HTTP ${response.status}`);
				}
				return response.blob();
			})
			.then((blob) => {
				const objectUrl = window.URL.createObjectURL(blob);
				const link = document.createElement("a");
				link.href = objectUrl;
				link.download = filename;
				link.style.display = "none";
				document.body.appendChild(link);
				link.click();
				document.body.removeChild(link);
				window.URL.revokeObjectURL(objectUrl);
			})
			.catch((error) => {
				showToast(errorHeading, error.message, "error");
			});
	},

	/**
	 * Display content in a floating frame
	 * @param {string} content - Content to display
	 * @param {string} floatingId - ID of the floating element
	 */
	displayResultInFloatingFrame: function(content, floatingId) {
		const stringifyres = String(content)
			.replace(/</g, "&lt;")
			.replace(/>/g, "&gt;");

		const renderedContent = `<pre style="padding: 20px; background-color: #f0f0f0; color: #333; font-family: monospace; white-space: pre-wrap; word-wrap: break-word;">${stringifyres}</pre>`;
		Utils.toggleHTMLInFloatingModal(renderedContent);
	},

	/**
	 * Open content result in a floating frame
	 * @param {string} source - Source of the content to open
	 */
	openResultContent: function(source) {
		if (!this.isDownloadUrl(source)) {
			this.displayResultInFloatingFrame(source);
			return;
		}

		fetch(source)
			.then((response) => {
				if (!response.ok) {
					throw new Error(`HTTP ${response.status}`);
				}
				return response.text();
			})
			.then((content) => {
				this.displayResultInFloatingFrame(content);
			})
			.catch((error) => {
				showToast(errorHeading, error.message, "error");
			});
	},


	// --- MISC FUNCTIONALITIES ---

	/**
	 * Decode a JWT token
	 * @param {string} token - JWT token to decode
	 * @returns {object} - Decoded JWT payload
	 */
	decodeJWT: function(token) {
	    let base64Url = token.split(".")[1];
	    let base64 = base64Url.replace(/-/g, "+").replace(/_/g, "/");
	    let jsonPayload = decodeURIComponent(window.atob(base64).split("").map(function(c) {
	        return `%${("00" + c.charCodeAt(0).toString(16)).slice(-2)}`;
	    }).join(""));

	    return JSON.parse(jsonPayload);
	},

	/**
	 * Remove trailing and leading spaces
	 * @param {string} string - text to trim
	 * @returns {string} - trimmed text
	 */
	trimString: function(string) {
		return string.replace(/^\s+|\s+$/g, "");
	},

	/**
	 * Extract a readable message from a jQuery AJAX error (jqXHR).
	 * The response body and its message are not always strings, so they are
	 * normalized here to avoid displaying "[object Object]" in error toasts.
	 * @param {object|string} error - error passed to the AJAX callback
	 * @returns {string} - human readable error message
	 */
	getErrorMessage: function(error) {
		const body = error && error.responseJSON;
		let message = (body && (body.message || body.error))
			|| (error && error.message)
			|| (error && error.statusText)
			|| error;

		if (message && typeof message === "object") {
			message = message.message || JSON.stringify(message);
			if (message === "{}" || message === "[]") message = null;
		}

		return message ? String(message) : "Unknown error";
	}
}